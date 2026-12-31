import { isRetryable } from "../alerts/operator-alert.ts";
import { watchPlanAllowance } from "../alerts/plan-allowance.ts";
import { watchSearchAllowance } from "../alerts/search-allowance.ts";
import { takeSeenMidTurn } from "../claude/mid-turn.ts";
import { readCodexMeter } from "../codex/meter.ts";
import { grokTurnOf, isGrokAnyInbound } from "../grok/session.ts";
import { guestSpendSubsystem } from "../guests/access.ts";
import { getChatDisplayName } from "../imessage/participants.ts";
import { type InboundMessage, isChipInTurn } from "../imessage/types.ts";
import { envelopeNeedsBrowser } from "../model/mcp-config.ts";
import { planModelName } from "../model/roles.ts";
import {
  type ModelRunResult,
  compactConfigFor,
  enterModelThread,
  runModel,
  shouldReanchorCodex,
} from "../model/runner.ts";
import { ensurePersonFile } from "../persona/ensure.ts";
import { ensureGroupFile } from "../persona/groups.ts";
import { ensureSandbox } from "../persona/sandbox.ts";
import { tierForSessionKey } from "../security/policy.ts";
import { pipeline as watchPipeline } from "../security/watch/bus.ts";
import { voiceBindingFor } from "../sessions/call-binding.ts";
import { type SessionKey, conversationKey, profileIdFromKey, taskOf } from "../sessions/key.ts";
import { isMirrorSession } from "../sessions/key.ts";
import { isSessionStale } from "../sessions/staleness.ts";
import { skillIndexFor } from "../skills/index-text.ts";
import { recordCompaction, recordSpend, resumedRunSpend } from "../spend/ledger.ts";
import { guarded } from "../util/every.ts";
import { genId } from "../util/ids.ts";
import { beginTurn, endTurn, withLogContext } from "../util/log-context.ts";
import { log, shortSession } from "../util/log.ts";
import { joinWebTurn, webTurnOf } from "../webchat/session.ts";
import { type CompactionWanted, compactionWanted, startIfWanted, turnBegan } from "./compaction.ts";
import type { Deps } from "./deps.ts";
import { sentinelAt } from "./sanitize-outbound.ts";
import {
  type PendingEntry,
  clearPending,
  drainPending,
  pendingToInbound,
  splitSeenMidTurn,
} from "./session-queue.ts";
import { openTurnSends } from "./turn-sends.ts";
import { admitGuest } from "./turn/admission.ts";
import { openDelivery } from "./turn/delivery.ts";
import { assembleEnvelope, logInbound } from "./turn/envelope.ts";
import { runFailed } from "./turn/failed-run.ts";
import { cleanInbound, senderLabelFor } from "./turn/inbound-text.ts";
import { gatherInbound, lookUp } from "./turn/lookups.ts";
import { flushQueuedReply } from "./turn/queued-reply.ts";
import type { CatchUp, Pass, Turn } from "./turn/state.ts";

/** Per-turn options. */
export type TurnOpts = { catchUp?: CatchUp; run?: typeof runModel };

/** What each running turn was asked, by session: the texts of its batch.
 *  Read when a FaceTime call needs the session and the turn cannot hand its
 *  own work off in time (calls/takeover.ts). */
const inFlight = new Map<SessionKey, string>();

export function inFlightRequest(key: SessionKey): string | null {
  return inFlight.get(key) || null;
}

export async function handleBatch(
  key: SessionKey,
  batch: InboundMessage[],
  deps: Deps,
  opts?: TurnOpts,
): Promise<void> {
  const turnController = new AbortController();
  const turnId = genId("model_turn");
  deps.turnControllers.set(key, turnController);
  inFlight.set(
    key,
    batch
      .map((m) => m.text)
      .filter(Boolean)
      .join("\n"),
  );
  // Mark this session as active so the watcher can route follow-up messages
  // to the pending queue while Claude is running.
  deps.activeSessions.add(key);
  // Durable-ack coverage: the inner turn bumps `max` to the highest rowId it
  // definitively disposed of (answered, tool-only, deliberate skip, or handed
  // to the durable retry machinery). Rows it re-enqueued for a later turn are
  // always above `max`, so their inbound_ack records survive until that turn.
  // A throw leaves max at 0 — acks stay, and boot replay recovers the burst.
  const ackCover = { max: 0 };
  // What the turn's size asks for, acted on after this locked section ends so
  // that a compaction never extends a turn's hold on it (channels/compaction.ts).
  const compactPlan: CompactPlan = { wanted: null, reanchor: false };
  turnBegan(key);
  // Every record written while this turn runs carries the conversation and
  // the turn, whichever channel it lands in: `edmund logs trace` reads a turn
  // back across all of them.
  const turnStarted = Date.now();
  beginTurn(key, turnId);
  log.event("model", "turn", "turn start", { session: key, turn: turnId, messages: batch.length });
  // The watch keeps a flight record per turn, starting from what was asked
  // and by whom: its judge needs both to tell a request from an injection.
  const asker = batch[0]?.fromHandle ?? null;
  watchPipeline.turnStarted(key, turnId, inFlight.get(key) ?? "", {
    handle: asker,
    tier: tierForSessionKey(deps.config, key),
    label: (asker && deps.contacts.displayName(asker)) || undefined,
  });
  const sends = deps.config.behavior.coalesce_pending
    ? openTurnSends(deps.config.paths.data_dir, key)
    : undefined;
  const undoAtEnd: Array<() => void> = [];
  try {
    return await withLogContext({ session: key, turn: turnId }, () =>
      handleBatchInner(
        key,
        batch,
        deps,
        opts,
        ackCover,
        {
          id: turnId,
          signal: turnController.signal,
          sends,
          atEnd: (undo) => undoAtEnd.push(undo),
        },
        compactPlan,
      ),
    );
  } finally {
    for (const undo of undoAtEnd) guarded("the end of a turn", undo)();
    sends?.close();
    log.event("model", "turn", "turn end", {
      session: key,
      turn: turnId,
      ms: Date.now() - turnStarted,
      interrupted: turnController.signal.aborted || undefined,
    });
    endTurn(key, turnId);
    watchPipeline.turnEnded(key, turnId);
    // Anything still parked (e.g. a message that landed after the gate's
    // last drain, or one the model only peeked at via check_incoming)
    // deserves a turn — re-queue it rather than discard. With coalescing
    // off, keep the legacy behavior (it was enqueued separately already).
    if (deps.config.behavior.coalesce_pending) {
      const leftovers = drainPending(key, deps.config.paths.data_dir);
      const ref = batch[0]!;
      for (const e of leftovers) deps.pipeline?.enqueue(key, pendingToInbound(e, ref));
    } else {
      clearPending(key, deps.config.paths.data_dir);
    }
    if (ackCover.max > 0) deps.state.clearInboundAcks(key, ackCover.max);
    deps.activeSessions.delete(key);
    if (deps.turnControllers.get(key) === turnController) {
      deps.turnControllers.delete(key);
      inFlight.delete(key);
    }
    // AFTER the leftover re-enqueue above, so a compaction can see that work
    // is already waiting (queuedCount) and give way to it.
    if (compactPlan.reanchor) reanchorCodexThread(key, deps);
    startIfWanted(key, compactPlan.wanted, {
      config: deps.config,
      state: deps.state,
      locks: deps.locks,
      queuedCount: (k) => deps.pipeline?.queuedCount(k) ?? 0,
    });
  }
}

/**
 * Codex's version of a compaction: forget the thread id so the next turn
 * cold-starts, seeded by history-on-cold with the recent conversation.
 *
 * A plain DB write, deliberately not a locked section: if a follow-up turn is
 * already running on the old thread, it persists a fresh id afterwards and the
 * threshold simply trips again on that turn — re-anchoring converges instead
 * of racing.
 */
function reanchorCodexThread(key: SessionKey, deps: Deps): void {
  deps.state.setModelSession(key, null, "codex");
  log.info("compaction", "codex thread re-anchored — next turn cold-starts with history", {
    session: shortSession(key),
  });
}

/** What a finished turn asks of compaction (see handleBatch). */
type CompactPlan = { wanted: CompactionWanted | null; reanchor: boolean };

/** How many times one turn can be re-run to fold in messages that arrived
 * while it was running before we stop coalescing and deliver. */
const MAX_COALESCE_ITERS = 3;

/** Opt-IN sentinel: replies go out as plain messages by default; a reply
 *  starting with `[thread]` (or `[threaded]`, `[reply]`) is instead threaded
 *  natively under the message that triggered the turn. The marker is stripped
 *  before sending. (Group-only, and only when config.behavior.reply_threading
 *  is on — that flag is the master enable for native threading.) */
const THREAD_OPT_IN_RE = /^\s*\[(?:thread(?:ed)?|reply)\]\s*/i;

async function handleBatchInner(
  key: SessionKey,
  batch: InboundMessage[],
  deps: Deps,
  opts: TurnOpts | undefined,
  // See handleBatch: highest rowId this turn definitively disposed of.
  ackCover: { max: number },
  modelTurn: {
    id: string;
    signal: AbortSignal;
    sends: ReturnType<typeof openTurnSends>;
    /** Run when the turn is over, whichever way it ends. */
    atEnd: (undo: () => void) => void;
  },
  // See handleBatch: flipped when usage trips the auto-compact threshold;
  // the compact itself runs after this locked section releases.
  compactPlan: CompactPlan,
): Promise<void> {
  const { config, state, contacts, chatDb } = deps;
  const first = batch[0]!;
  const isGroup = first.isGroup;
  const mirrorTurn = isMirrorSession(key);
  const callVoice = voiceBindingFor(key);
  const grokTurn = grokTurnOf(batch);

  const sessionBefore = state.getSession(key);
  const stale = isSessionStale(sessionBefore, config.behavior.session_idle_hours);
  // A change of CLI is made here, before anything below writes the row. A
  // provider's opaque transcript is never sent to the other provider: the
  // outgoing thread is set aside, and this CLI's own is carried on when it
  // has one that can be shown what it missed (enterModelThread). With none,
  // the id is empty and the turn is cold, so history-on-cold seeds the new
  // thread with the recent conversation on its very first turn.
  const { transition, backend: selectedBackend, cold } = await enterModelThread(key, config, state);
  const session = transition.switched ? state.getSession(key) : sessionBefore;
  if (stale && session?.claudeSessionId) {
    console.log(`[session] ${key} idle >${config.behavior.session_idle_hours}h, cold-starting`);
  }
  if (transition.switched) {
    console.log(
      `[session] ${key} ${transition.priorBackend} → ${selectedBackend}, ${
        transition.restored ? "carrying on its own thread" : "carrying recent history"
      }`,
    );
  }
  const claudeSessionId = stale ? null : (session?.claudeSessionId ?? null);
  const senderLabel = senderLabelFor([first], contacts);

  const admitted = await admitGuest(key, batch, { mirrorTurn, senderLabel }, deps);
  if (!admitted) {
    ackCover.max = Math.max(...batch.map((m) => m.rowId));
    return;
  }
  const { guest } = admitted;

  // First-encounter scaffold: drop an empty persona file the first time a
  // contact or group writes us. Person files key by handle; group files key
  // by chatGuid. Both are then maintained by the background maintainer
  // (and writable by the model via the corresponding MCP tools).
  // Skipped for guest tiers: their memory is conversation-scoped only — no
  // person profile is created or maintained for them.
  if (first.fromHandle && !guest) {
    const handle = isGroup ? contacts.canon(first.fromHandle) : profileIdFromKey(key);
    if (handle !== key) ensurePersonFile(handle, contacts.displayName(handle));
  }
  if (isGroup) {
    ensureGroupFile(profileIdFromKey(key), getChatDisplayName(chatDb, first.chatGuid));
  }

  // Per-session sandbox for file-based scratch work (webpages, notes, etc.).
  const sandboxPath = ensureSandbox(
    key,
    isGroup ? null : (contacts.displayName(first.fromHandle ?? "") ?? null),
  );

  const turn: Turn = {
    key,
    id: modelTurn.id,
    batch,
    first,
    isGroup,
    deps,
    catchUp: opts?.catchUp,
    session,
    senderLabel,
    sandboxPath,
    guest,
    mirrorTurn,
    callVoice,
    grokTurn,
    chippingIn: isChipInTurn(batch),
    claudeSessionId,
    webTurn: webTurnOf(batch),
    pendingOffer: null,
    heldPage: null,
  };
  if (!(await flushQueuedReply(turn))) return;

  const delivery = openDelivery(turn, modelTurn);
  const { typing, sendDeliver } = delivery;

  // Native reply-to anchor: thread the reply to the most recent inbound we
  // actually answered. Updated each coalesce iteration so a synthesized
  // reply threads under the latest message, not the original one. Parked
  // messages carry their msgGuid through the queue, so this stays accurate.
  let replyAnchor = batch[batch.length - 1]!.msgGuid || "";

  // What this turn has asked so far, for a follow-up that needs a new thread
  // after a persona edit.
  const revisionHistory: string[] = [];

  // Re-queue parked messages as a fresh turn (used when the model keeps its
  // draft or replies tool-only — those messages still deserve a turn).
  const reEnqueue = (msgs: InboundMessage[]): void => {
    for (const m of msgs) deps.pipeline?.enqueue(key, m);
  };

  // Loop: run the turn, then if message(s) were parked while it ran, re-run
  // once with the drafted reply + the new message(s) so the model can fold
  // everything into a single coherent answer. Bounded by MAX_COALESCE_ITERS.
  let messages: InboundMessage[] = batch;
  let prevDraft: string | null = null;
  const folded = [...batch];
  const retryingDraft = batch.some((message) => message.retryingDraft);
  let draftThroughMs = batch[batch.length - 1]!.timestampMs;

  // Durable-ack bookkeeping: `foldedMax` = highest rowId folded into this
  // turn so far (batch + every coalesce iteration); `prevFoldedMax` = the
  // same, excluding the current iteration's messages — the KEEP_DRAFT path
  // re-enqueues those, so the draft only covers up to prevFoldedMax.
  let foldedMax = Math.max(...batch.map((m) => m.rowId));
  let prevFoldedMax = foldedMax;
  let prevWebTurn = turn.webTurn;

  // Parked messages a run of this turn was shown mid-turn and saw
  // (mid-turn.ts). The model answered them then, or folded them into this
  // reply, so they get no follow-up pass and no turn of their own, and their
  // acks go now. Only the success paths drain through here: a failed turn
  // leaves them parked, and handleBatch re-queues them.
  const seenMidTurn = new Set<string>();
  const drainUnanswered = (): PendingEntry[] => {
    const { seen, rest } = splitSeenMidTurn(drainPending(key, config.paths.data_dir), seenMidTurn);
    for (const e of seen) state.deleteInboundAck(e.rowId);
    deps.website?.seen(seen.map((e) => e.msgGuid));
    if (seen.length > 0) {
      console.log(`[mid-turn] ${shortSession(key)} ${seen.length} message(s) seen within the turn`);
    }
    return rest;
  };

  for (let iter = 0; iter < MAX_COALESCE_ITERS; iter++) {
    const isCoalesce = prevDraft !== null;
    const last = messages[messages.length - 1]!;
    const lastInboundMs = last.timestampMs;
    if (last.msgGuid) replyAnchor = last.msgGuid;
    const coldStart = iter === 0 && (cold || !turn.claudeSessionId);

    const cleaned = cleanInbound(messages, isGroup, config.identity.names);

    const pass: Pass = { iter, messages, cleaned, coldStart };
    const gathered = await gatherInbound(turn, pass);

    if (!gathered.addressed) {
      if (process.env.DEBUG) {
        console.log(`[gate] post-transcribe skip ${key}: no mention in text or transcripts`);
      }
      if (isCoalesce && prevDraft) await sendDeliver(prevDraft, draftThroughMs);
      // Intentional skip. No mention, not addressed to us.
      ackCover.max = foldedMax;
      return;
    }

    const found = await lookUp(turn, pass, gathered);
    const { recallResult, lateSkills } = found;
    const { baseEnvelope, envelope } = await assembleEnvelope(
      turn,
      pass,
      gathered,
      found,
      prevDraft === null
        ? null
        : { text: prevDraft, throughMs: draftThroughMs, sent: delivery.sentSoFar() },
      retryingDraft,
    );
    logInbound(turn, pass, gathered, found, envelope);

    // Pre-turn write: just stamp last_inbound_ms (+ session id) on the
    // existing row so the recovery sweeper sees the in-flight turn. Full
    // upsertSession is reserved for end-of-turn writes (sendDeliver,
    // tool-only branch) where lastOutboundMs / claudeSessionId may have
    // moved. Cuts pre-turn work from a full UPSERT to a one-column update.
    state.markTurnStart({
      sessionKey: key,
      claudeSessionId: turn.claudeSessionId,
      chatGuid: first.chatGuid,
      isGroup: isGroup ? 1 : 0,
      lastInboundMs,
    });

    callVoice?.onTurnStarted(modelTurn.id);
    if (mirrorTurn) {
      await deps.mirrorLifecycle?.onStarted(
        modelTurn.id,
        batch.map((m) => m.msgGuid),
      );
      await deps.mirrorLifecycle?.onActivity(modelTurn.id, "thinking");
    }
    delivery.armLivenessTyping();
    const turnStartedAt = Date.now();
    if (iter === 0 && !retryingDraft) {
      delivery.startWorkAck(cleaned.map((m) => m.text).join(" "), turnStartedAt);
    }
    const acknowledgment = delivery.acknowledgment();
    const modelRun: Promise<ModelRunResult> = (opts?.run ?? runModel)(
      {
        sessionKey: key,
        envelope,
        revisionHistory: isCoalesce ? [...revisionHistory] : undefined,
        senderLabel,
        senderHandle: first.fromHandle || null,
        sandboxPath,
        skillIndex: skillIndexFor({ config, dataDir: config.paths.data_dir, sessionKey: key }),
        // Browser intent from the user's ACTUAL new messages — not the
        // whole envelope, whose history/link blocks carry URLs that made
        // the worker's browser binding flap (and cold-respawn) with the
        // history window.
        browserHint: cleaned.some((m) => envelopeNeedsBrowser(m.text)),
        images: gathered.inboundImagePaths.length > 0 ? gathered.inboundImagePaths : undefined,
        // /compact runs in-place against the warm worker now, so we no
        // longer need a forced cold-spawn from the channel side. Only a
        // provider switch starts fresh, and runModel sets that itself.
        freshSession: false,
        // What a carried-on thread is shown stops where this turn's own
        // messages begin.
        gapUntilMs: first.timestampMs,
        // Typing bubble: latch ON the moment the model emits its first
        // user-facing text block (or starts a send_message), and ignore
        // every subsequent `false`. Background work (tool calls before
        // the first text, mid-reply tool calls, thinking) stays dark —
        // the user shouldn't see a bubble while we're fetching a webpage
        // or running a skill. But once the model has started talking,
        // keep the bubble lit through any tool-text-tool-text pattern
        // so it doesn't flicker mid-reply. The bubble is cleared by
        // sendDeliver / the error branch / the tool-only branch when
        // the turn actually concludes.
        onTyping: (active) => {
          if (active) {
            // The model is showing life (text block or mid-turn
            // send_message) — the liveness fallback isn't needed.
            delivery.cancelLivenessTyping();
            typing?.start();
          }
        },
        onActivity: (activity, detail) => {
          if (activity === "working") acknowledgment?.working();
          lateSkills?.poke();
          if (mirrorTurn) void deps.mirrorLifecycle?.onActivity(modelTurn.id, activity, detail);
          deps.website?.activity(key, activity, detail);
        },
        onTextDelta: (text) => {
          if (mirrorTurn) void deps.mirrorLifecycle?.onTextDelta(modelTurn.id, text);
          callVoice?.onTextDelta(modelTurn.id, text);
          deps.website?.text(key, text);
        },
        // On a call every message is already spoken as it arrives
        // (onTextDelta), so a note sent too would be said twice.
        onNote: callVoice ? undefined : delivery.sendNote,
        // Liveness lease: every stream event from the subprocess re-arms this
        // session's lock timer, so a long-but-active turn (a 40-minute video
        // edit) holds its lock for as long as the work genuinely takes. The
        // lock only releases early when the turn goes silent past the ceiling.
        onHeartbeat: () => deps.locks?.touch(key),
        signal: modelTurn.signal,
        // Guest tiers: reduced tool loadout + campaign context, resolved
        // above. Undefined for the operator tier — full Edmund, unchanged.
        guest: guest
          ? {
              tier: guest.tier,
              campaignKey: guest.campaign?.key ?? null,
              campaignContextPath: guest.campaign?.context ?? null,
              loadout: guest.campaign?.loadout ?? "guest",
            }
          : undefined,
      },
      config,
      state,
    ).catch((err): ModelRunResult => {
      // A follow-up has already left the pending queue. Give a transient
      // rejection the same recovery as a returned runner error.
      const error = err instanceof Error ? err.message : String(err);
      if ((!isCoalesce && !retryingDraft) || !isRetryable(error)) throw err;
      return { ok: false, backend: selectedBackend, error };
    });
    // Ended before anything after the turn runs, thrown or not: a late
    // suggestion must never reach the next turn.
    const endLateSkills = () => lateSkills?.end();
    modelRun.then(endLateSkills, endLateSkills);
    if (acknowledgment) modelRun.then(acknowledgment.close, acknowledgment.close);
    const result = await modelRun;
    const seenNow = takeSeenMidTurn(key);
    if (result.ok) for (const u of seenNow) seenMidTurn.add(u);
    // Model time is over either way — a notice after this point would race
    // the actual reply (or land after an error branch already spoke).
    delivery.cancelLivenessTyping();
    // Spend ledger: one row per model invocation (coalesce iterations each
    // count — each is a real API-spending run). Best-effort, never throws.
    recordSpend(config.paths.data_dir, {
      sessionKey: conversationKey(key),
      // Guest turns are tagged per campaign (`guest:<key>`, plain `guest`
      // for vouched) so the lifetime max_spend_usd cap can sum them.
      subsystem: guest
        ? guestSpendSubsystem(guest.campaign?.key ?? null)
        : taskOf(key) === null
          ? "turn"
          : "task",
      ...resumedRunSpend(result),
      durMs: Date.now() - turnStartedAt,
      contextTokens: result.ok ? (result.contextTokens ?? null) : null,
    });
    // Not awaited: a text to the operator must not hold this person's reply.
    void watchPlanAllowance({
      dataDir: config.paths.data_dir,
      marks: config.codex?.allowance_alert_percent,
      model: planModelName(config),
      alert: deps.alert,
      readMeter: readCodexMeter,
    });
    void watchSearchAllowance(config.paths.data_dir, deps.alert);
    if (result.ok) {
      for (const c of result.compactions ?? []) {
        if (c.trigger === "auto") recordCompaction(config.paths.data_dir, key, "auto");
      }
    }
    if (!result.ok) {
      const interrupted = modelTurn.signal.aborted;
      if (interrupted) ackCover.max = foldedMax;
      await runFailed(turn, result, {
        interrupted,
        isCoalesce,
        retryingDraft,
        folded,
        cleaned,
        typing,
      });
      return;
    }
    turn.claudeSessionId = result.claudeSessionId;
    state.setClaudeSessionId(key, result.claudeSessionId);
    // A failed attempt must not hide its recall results from a retry.
    try {
      recallResult.onShown?.();
    } catch (err) {
      console.warn(`[recall] failed to record shown items: ${String(err)}`);
    }

    // Decision only. The compaction runs in its own locked section after this
    // turn's (handleBatch): inside the turn's lock a 168 s compaction held a
    // follow-up message hostage, and before delivery it sat between the
    // finished answer and the person. Codex threads only grow, so past the
    // threshold the thread id is dropped after the lock is released.
    const maybeAutoCompact = (): void => {
      compactPlan.wanted = compactionWanted(key, result, { config, state });
      compactPlan.reanchor = shouldReanchorCodex(result, compactConfigFor("codex", config));
    };

    // Tool-only turn: the reply went out through tool calls, or the model chose silence.
    if (!result.reply) {
      await delivery.settleWithoutText(lastInboundMs);
      maybeAutoCompact();
      // Anything parked during this turn still needs a turn of its own.
      reEnqueue(drainUnanswered().map((e) => pendingToInbound(e, first)));
      ackCover.max = foldedMax;
      return;
    }

    // Replies are plain by default; the model opts into native threading for
    // this reply by prefixing it with `[thread]` — strip the marker, thread
    // under the message that triggered the turn.
    let replyText = result.reply;
    let threadAnchor: string | null = null;
    if (THREAD_OPT_IN_RE.test(replyText)) {
      replyText = replyText.replace(THREAD_OPT_IN_RE, "");
      threadAnchor = replyAnchor || null;
    }

    // KEEP_DRAFT: the model decided the parked message(s) don't change its
    // earlier draft. Send the draft, give the new message(s) their own turn.
    // Ack-cover: this iteration's messages (the "new" ones that didn't change
    // the draft) are re-enqueued, so the draft only covers the prior batch.
    if (isCoalesce && prevDraft && sentinelAt(replyText, "KEEP_DRAFT")) {
      const leftovers = drainUnanswered().map((e) => pendingToInbound(e, first));
      reEnqueue([...messages, ...leftovers]);
      turn.webTurn = prevWebTurn;
      deps.website?.joined(key, turn.webTurn);
      await sendDeliver(prevDraft, draftThroughMs);
      // No compact trip here on purpose: this path ALWAYS re-enqueues at
      // least `messages`, so a turn is already queued behind us — the
      // deferred compact would just see queuedCount > 0 and skip anyway.
      ackCover.max = prevFoldedMax;
      return;
    }

    // More message(s) parked while this turn ran? Re-run once more with the
    // draft + the new message(s) folded in — unless we've hit the iteration
    // cap, in which case deliver now and let the rest become the next turn.
    if (config.behavior.coalesce_pending && iter + 1 < MAX_COALESCE_ITERS) {
      const parked = drainUnanswered();
      if (parked.length > 0) {
        await delivery.notesOut();
        revisionHistory.push(baseEnvelope);
        prevDraft = replyText;
        prevFoldedMax = foldedMax;
        draftThroughMs = lastInboundMs;
        messages = parked.map((e) => pendingToInbound(e, first));
        folded.push(...messages);
        foldedMax = Math.max(foldedMax, ...messages.map((m) => m.rowId));
        // A parked text is a real iMessage: the reply now answers it too.
        if (grokTurn && messages.some((m) => !isGrokAnyInbound(m))) grokTurn.alsoText = true;
        prevWebTurn = turn.webTurn;
        turn.webTurn = joinWebTurn(turn.webTurn, messages, true);
        deps.website?.joined(key, turn.webTurn);
        deps.website?.clear(key);
        continue;
      }
    }

    await sendDeliver(replyText, lastInboundMs, threadAnchor);
    // Tell the mirror the turn is over. Every OTHER outcome (silent, error,
    // interrupted, tool-only) reported itself; the successful path never did,
    // so the orchestrator's activeTurnId stayed set for the whole session and
    // "is the model still working?" was unanswerable. sendDeliver only queues
    // the audio, so speech is still in flight here — the orchestrator settles
    // the volley when playback finishes, exactly as before.
    if (mirrorTurn) await deps.mirrorLifecycle?.onSettled(modelTurn.id, "delivered");
    callVoice?.onTurnSettled(modelTurn.id, "delivered");
    // Reply is on the wire — record the compact trip if usage warrants it.
    // (The coalesce `continue` path above deliberately skips this: it hasn't
    // delivered anything yet, and the next iteration re-evaluates the
    // threshold against fresh usage.)
    maybeAutoCompact();
    // If we bailed out of coalescing at the iteration cap, anything still
    // parked becomes the next turn.
    if (config.behavior.coalesce_pending) {
      reEnqueue(drainUnanswered().map((e) => pendingToInbound(e, first)));
    }
    ackCover.max = foldedMax;
    return;
  }
}

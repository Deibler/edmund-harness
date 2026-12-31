import type { Config } from "../../../src/config/config.ts";
import type { CronStore } from "../../../src/cron/store.ts";
import type { CronJob } from "../../../src/cron/types.ts";
import {
  FIRE_LANDING_WINDOW_MS,
  type GhostSmsHistory,
  contactFires,
  unpromptedMessages,
  withLandingEvidence,
} from "../../../src/ghost/landed.ts";
import {
  type FireRecord,
  type GhostPrefsStore,
  enrollmentDefaults,
} from "../../../src/ghost/prefs.ts";
import {
  type EnqueueResult,
  enqueueBrownNoseFire,
  isBrownNoseEvent,
} from "../../../src/ghost/queue.ts";
import {
  type GhostDecision,
  readRecentDecisions,
  recordDecisionNote,
  runGhostTick,
} from "../../../src/ghost/think.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import type { SessionKey } from "../../../src/sessions/key.ts";
import type { StateStore } from "../../../src/sessions/store.ts";
import type { BnFireDto, BnRunDto, BnRunStage } from "../types.ts";
import {
  type StoredDecision,
  decisionKind,
  forceChecks,
  toDecisionDto,
  toFireDto,
  toQueuedDto,
  whenText,
} from "./brownnose.ts";
import { sessionLabel } from "./labels.ts";

export type BrownnoseDeps = {
  state: StateStore;
  prefs: GhostPrefsStore;
  contacts: ContactBook;
  chatDb: ChatDb;
  config: Config;
  crons: CronStore;
  /** The text-message line's transcript, when the line is on. chat.db holds
   *  nothing for those chats: without this a look at one reads it as empty
   *  (measured 2026-12-05: 0 of a chat's 29 messages were in the prompt of
   *  the look the page had just started). */
  sms?: GhostSmsHistory | null;
  /** The ghost's look at a chat. A test's stand-in; the real one otherwise. */
  runTick?: typeof runGhostTick;
};

/**
 * The looks the operator starts from the brown-nose page, and what is worked
 * out once for every part of that page: what a chat shows of a fire, its
 * decision log, what is queued. The routes over it are in
 * ../routes/brownnose.ts.
 */
export function brownnoseRuns(deps: BrownnoseDeps) {
  const labelDeps = { contacts: deps.contacts, chatDb: deps.chatDb };
  const landing = { chatDb: deps.chatDb, contacts: deps.contacts, sms: deps.sms ?? undefined };
  const runTick = deps.runTick ?? runGhostTick;
  const label = (key: SessionKey) => sessionLabel(key, labelDeps);

  // ── what the chat shows of a fire ───────────────────────────────────
  // Read from chat.db (or the SMS store) and kept once the fire's window
  // has closed, after which it cannot change.
  const sentCache = new Map<number, NonNullable<BnFireDto["sent"]>>();
  const sentFor = (f: FireRecord, nowMs: number): NonNullable<BnFireDto["sent"]> => {
    const kept = sentCache.get(f.id);
    if (kept) return kept;
    const sent = unpromptedMessages(
      f.sessionKey,
      landing,
      f.firedAtMs,
      f.firedAtMs + FIRE_LANDING_WINDOW_MS,
    );
    if (nowMs - f.firedAtMs > FIRE_LANDING_WINDOW_MS) sentCache.set(f.id, sent);
    return sent;
  };
  /** A fire as the page shows it. Edmund writing first in its window is the
   *  fire's own message, whatever label the send path left on it. */
  const fireDto = (f: FireRecord, nowMs: number): BnFireDto => {
    const sent = sentFor(f, nowMs);
    const seen = sent.length > 0 && !f.delivered ? { ...f, delivered: true } : f;
    return toFireDto(seen, label(f.sessionKey), nowMs, sent);
  };

  // ── decision logs ───────────────────────────────────────────────────
  // One file per chat; the overview reads about a hundred of them, so each
  // is kept for half a minute and dropped when a run ends for its chat.
  const DECISIONS_TTL_MS = 30_000;
  const decisionCache = new Map<string, { atMs: number; rows: StoredDecision[] }>();
  const decisionsFor = (key: SessionKey, nowMs: number): StoredDecision[] => {
    const kept = decisionCache.get(key);
    if (kept && nowMs - kept.atMs < DECISIONS_TTL_MS) return kept.rows;
    const rows = readRecentDecisions(key, 400) as StoredDecision[];
    decisionCache.set(key, { atMs: nowMs, rows });
    return rows;
  };

  const queuedJobs = (key?: SessionKey): CronJob[] =>
    deps.crons
      .listActive(key)
      .filter((j) => isBrownNoseEvent(j.systemEvent))
      .sort((a, b) => a.nextFireMs - b.nextFireMs);

  // ── runs the operator started ───────────────────────────────────────
  type Run = {
    id: string;
    sessionKey: SessionKey;
    mode: "force" | "ask";
    nudge: string | null;
    when: "now" | "ghost";
    startedAtMs: number;
    decidedAtMs: number | null;
    decision: GhostDecision | null;
    enqueue: EnqueueResult | null;
    error: string | null;
    dismissed: boolean;
  };
  const runs: Run[] = []; // newest first
  const RUNS_KEPT = 40;
  const RUNS_SHOWN_FOR_MS = 24 * 3_600_000;
  /** Each look is a model process of its own; two at once is plenty. */
  const MAX_LOOKS_AT_ONCE = 2;
  let runSeq = 0;
  const isThinking = (r: Run) => r.decidedAtMs === null;
  const thinkingOn = (key: SessionKey) => runs.some((r) => r.sessionKey === key && isThinking(r));

  const runDto = (r: Run, nowMs: number): BnRunDto => {
    const base = {
      id: r.id,
      sessionKey: r.sessionKey,
      label: label(r.sessionKey),
      mode: r.mode,
      nudge: r.nudge,
      when: r.when,
      startedAtMs: r.startedAtMs,
      decidedAtMs: r.decidedAtMs,
      decision: r.decision ? toDecisionDto(r.decision as StoredDecision) : null,
      jobId: null as string | null,
      fireAtMs: null as number | null,
      fire: null as BnFireDto | null,
      replaced: 0,
    };
    const at = (
      stage: BnRunStage,
      headline: string,
      detail: string | null = null,
      more: Partial<BnRunDto> = {},
    ): BnRunDto => ({
      ...base,
      stage,
      live: stage === "thinking" || stage === "queued" || stage === "writing",
      headline,
      detail,
      ...more,
    });

    if (isThinking(r)) {
      return at(
        "thinking",
        r.mode === "force"
          ? "The ghost is reading the chat and preparing the message"
          : "The ghost is looking at the chat",
        "It reads the recent conversation and what it knows about them, and can research or draft before it decides. Usually under a minute; up to six.",
      );
    }
    if (r.error) return at("failed", "The look failed", r.error);
    const d = r.decision;
    if (!d) return at("failed", "The look ended without a decision");
    if (!d.act) {
      const kind = decisionKind(d as StoredDecision);
      if (kind === "rule") return at("blocked", "Not started", d.reason);
      if (kind === "error") return at("failed", "The ghost's run failed", d.reason);
      return at(
        "said_no",
        "The ghost decided not to reach out",
        d.snoozeUntilMs
          ? `${d.reason} (It will leave this chat alone until ${new Date(d.snoozeUntilMs).toLocaleString()}, or until they write.)`
          : d.reason,
      );
    }
    if (!r.enqueue?.enqueued) {
      return at(
        "queue_failed",
        "The ghost wanted to reach out, but it could not be queued",
        r.enqueue?.reason ?? null,
      );
    }
    const jobId = r.enqueue.jobId;
    const replaced = r.enqueue.replaced?.length ?? 0;
    const more = { jobId, replaced, fireAtMs: r.enqueue.jitteredFireAtMs };
    const tz = deps.prefs.get(r.sessionKey)?.timezone ?? deps.config.brown_nose.default_timezone;

    const fire = deps.prefs.fireForJob(jobId);
    if (fire) {
      const dto = fireDto(fire, nowMs);
      const withFire = { ...more, fire: dto, fireAtMs: fire.firedAtMs };
      if (dto.result === "sent") return at("sent", "Sent", null, withFire);
      if (dto.result === "writing") {
        return at(
          "writing",
          "The main model is writing it now",
          "It has the brief and the recent thread, does any work the message needs, then sends.",
          withFire,
        );
      }
      if (dto.result === "kept_quiet") {
        return at(
          "kept_quiet",
          "Not sent: the main model stayed quiet",
          r.mode === "force"
            ? "It was told this one had no veto and answered with nothing to send anyway. Nothing reached the chat."
            : "It read the brief against the chat as it is now and chose not to send. Nothing reached the chat.",
          withFire,
        );
      }
      return at(
        "send_failed",
        dto.result === "interrupted" ? "Cut off before it was sent" : "The send failed",
        "The main model's run or the delivery did not finish. Nothing reached the chat; the reason is in the daemon log under brown-nose-fire.",
        withFire,
      );
    }

    const job = deps.crons.get(jobId);
    if (!job || job.status === "canceled") {
      return at("cancelled", "The queued message was cancelled", null, more);
    }
    if (job.status === "active" || job.status === "paused") {
      const late = nowMs - job.nextFireMs;
      return at(
        "queued",
        late > 0
          ? "Brief ready: going out now"
          : `Brief ready: goes out ${whenText(job.nextFireMs, tz)}`,
        late > 120_000
          ? "It was due a few minutes ago and has not started. The daemon sends queued messages: check that it is running."
          : null,
        { ...more, fireAtMs: job.nextFireMs },
      );
    }
    // The job came up and there is no fire record: it was dropped before the
    // main model ran, and the send path wrote down why.
    const since = (job.lastFiredMs ?? r.decidedAtMs ?? r.startedAtMs) - 1000;
    const note = decisionsFor(r.sessionKey, nowMs).find(
      (x) => x.note === "fire-dropped" && x.tickAtMs >= since,
    );
    if (note) return at("not_sent", "Not sent", note.reason ?? null, more);
    if (nowMs - (job.lastFiredMs ?? nowMs) < 180_000) {
      return at("writing", "Going out now", null, more);
    }
    return at(
      "not_sent",
      "Not sent",
      "The queued message came up and no message was recorded for it. The daemon log (brown-nose-fire) has the reason.",
      more,
    );
  };

  const shownRuns = (nowMs: number, key?: SessionKey): BnRunDto[] =>
    runs
      .filter((r) => !r.dismissed && nowMs - r.startedAtMs < RUNS_SHOWN_FOR_MS)
      .filter((r) => !key || r.sessionKey === key)
      .slice(0, 12)
      .map((r) => runDto(r, nowMs));

  /** The facts the status and the force checks are worked out from. */
  const factsFor = (key: SessionKey, nowMs: number, checkChat: boolean) => {
    const prefs = deps.prefs.get(key);
    const raw = prefs ? deps.prefs.recentFires(key, 20) : [];
    return {
      config: deps.config,
      prefs,
      // On a chat's own page the labels are held against the chat, as the
      // ghost's gates do; the overview takes them as stamped (a hundred
      // chats, each a query).
      fires: checkChat ? withLandingEvidence(raw, key, landing, nowMs) : raw,
      lastInboundMs: deps.state.getSession(key)?.lastInboundMs ?? 0,
      queued: queuedJobs(key).map((j) => toQueuedDto(j, label(key))),
      nowMs,
      startsEnabled: enrollmentDefaults(deps.config.brown_nose, key).enabled,
    };
  };

  const execute = async (run: Run): Promise<void> => {
    const key = run.sessionKey;
    try {
      const decision = await runTick(
        {
          sessionKey: key,
          bypassActiveHours: true,
          bypassBudgets: true,
          trigger: "operator",
          ...(run.mode === "force"
            ? { forced: { nudge: run.nudge ?? undefined, asap: run.when === "now" } }
            : {}),
        },
        {
          config: deps.config,
          chatDb: deps.chatDb,
          contacts: deps.contacts,
          prefs: deps.prefs,
          ...(deps.sms ? { sms: deps.sms } : {}),
        },
      );
      run.decision = decision;
      if (!decision.act) {
        if (decision.snoozeUntilMs) deps.prefs.setSnooze(key, decision.snoozeUntilMs);
        return;
      }
      run.enqueue = enqueueBrownNoseFire({
        sessionKey: key,
        decision,
        config: deps.config,
        crons: deps.crons,
        sessionPrefs: deps.prefs.get(key),
        // Spacing counts from the last message that reached them. This used
        // to hand the queue every fire, so a message the main model had
        // vetoed still held the next one back two days.
        prefsStore: { recentFires: (k, limit) => contactFires(deps.prefs, k, landing, limit) },
        noJitter: run.when === "now",
      });
      if (!run.enqueue.enqueued) {
        // As the observer does: the log must not end on an ACT that was
        // never queued, or the next look takes it for a message sent.
        recordDecisionNote(key, {
          act: false,
          reason: `prior ACT was NOT delivered — enqueue failed: ${run.enqueue.reason}. The hook is still live if it hasn't expired.`,
          tickAtMs: Date.now(),
          note: "enqueue-failed",
        });
      }
    } catch (err) {
      run.error = err instanceof Error ? err.message : String(err);
    } finally {
      run.decidedAtMs = Date.now();
      decisionCache.delete(key);
    }
  };

  const startRun = (
    key: SessionKey,
    opts: { mode: "force" | "ask"; nudge: string | null; when: "now" | "ghost" },
  ): { run: Run } | { error: string; status: 409 | 400 } => {
    if (!deps.state.getSession(key)) return { error: "no such chat", status: 400 };
    if (thinkingOn(key)) {
      return { error: "The ghost is already working on this chat.", status: 409 };
    }
    if (runs.filter(isThinking).length >= MAX_LOOKS_AT_ONCE) {
      return {
        error: `The ghost is already working on ${MAX_LOOKS_AT_ONCE} chats. Wait for one to finish.`,
        status: 409,
      };
    }
    // Checked before the chat is set up, so a refused force leaves nothing behind.
    if (opts.mode === "force") {
      const blocked = forceChecks({ ...factsFor(key, Date.now(), true), running: false }).find(
        (c) => c.effect === "blocks",
      );
      if (blocked) return { error: blocked.text, status: 409 };
    }
    // Set up on first touch, so either button works on any chat.
    if (!deps.prefs.get(key)) {
      deps.prefs.upsert(key, { defaultsIfNew: enrollmentDefaults(deps.config.brown_nose, key) });
    }
    const run: Run = {
      id: `run_${Date.now().toString(36)}_${(runSeq++).toString(36)}`,
      sessionKey: key,
      mode: opts.mode,
      nudge: opts.nudge,
      when: opts.when,
      startedAtMs: Date.now(),
      decidedAtMs: null,
      decision: null,
      enqueue: null,
      error: null,
      dismissed: false,
    };
    runs.unshift(run);
    if (runs.length > RUNS_KEPT) runs.length = RUNS_KEPT;
    void execute(run);
    return { run };
  };

  return {
    labelDeps,
    label,
    fireDto,
    decisionsFor,
    queuedJobs,
    runs,
    isThinking,
    thinkingOn,
    runDto,
    shownRuns,
    factsFor,
    startRun,
  };
}

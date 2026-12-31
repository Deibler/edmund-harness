import { resolve } from "node:path";
import { compactTrigger, shouldCompact } from "../claude/auto-compact.ts";
import { type RunInput, type RunResult, runClaude } from "../claude/runner.ts";
import { evictWarmWorker } from "../claude/warm-pool.ts";
import { runCodex } from "../codex/runner.ts";
import type { Config } from "../config/config.ts";
import { pausedReason } from "../security/watch/state.ts";
import { leaveItNote } from "../sessions/blocked-before.ts";
import { isBlocked } from "../sessions/blocked.ts";
import type { SessionKey } from "../sessions/key.ts";
import { endScreenHold, screenLockPath } from "../sessions/screen-lock.ts";
import { isSessionStale } from "../sessions/staleness.ts";
import type { StateStore } from "../sessions/store.ts";
import { noteTurnStart } from "../sessions/turn-origin.ts";
import { aside } from "../util/aside.ts";
import { humanCount, log, shortSession } from "../util/log.ts";
import { type ModelBackend, backendForModel } from "./backend.ts";
import { classifyError } from "./failure-class.ts";
import { codexPersonaChanged } from "./persona.ts";
import { modelProfileForSession } from "./profile.ts";
import { promptFingerprint } from "./prompt-sections.ts";
import {
  type ThreadPlan,
  gapFits,
  planThread,
  readModelThreads,
  readThreadGap,
  threadGapBlock,
  writeModelThreads,
} from "./thread-park.ts";

export type ModelRunResult = RunResult & { backend: ModelBackend };

type CompactConfig = { enabled: boolean; threshold_tokens: number };

/**
 * The compact/re-anchor thresholds, resolved per backend.
 *
 * Claude compacts in place and Codex re-anchors, but until now both read
 * `[claude] auto_compact.threshold_tokens` — so the number tuned against a
 * 1m Claude window also decided when a 272k Codex thread was thrown away.
 * `[codex] threshold_tokens` overrides it; unset keeps the old behaviour.
 */
export function compactConfigFor(backend: ModelBackend, config: Config): CompactConfig {
  const base = config.claude.auto_compact;
  if (backend !== "codex") return base;
  return { ...base, threshold_tokens: config.codex.threshold_tokens ?? base.threshold_tokens };
}

/** Persistent Codex threads have no harness-invokable `/compact`. */
export function shouldReanchorCodex(result: ModelRunResult, compactConfig: CompactConfig): boolean {
  return (
    result.ok &&
    result.backend === "codex" &&
    shouldCompact(result.usage, compactConfig, result.contextTokens)
  );
}

/**
 * Apply the Codex context bound for non-channel invocations (cron,
 * proactive, recovery). Inbound channel turns defer this until after delivery
 * so coalescing can finish on the current native thread.
 */
export function reanchorCodexIfNeeded(
  result: ModelRunResult,
  compactConfig: CompactConfig,
  store: StateStore,
  sessionKey: RunInput["sessionKey"],
): boolean {
  if (!shouldReanchorCodex(result, compactConfig)) return false;
  store.setModelSession(sessionKey, null, "codex");
  log.info("compaction", "codex thread re-anchored — next turn starts cold", {
    session: sessionKey,
    context: result.ok ? result.contextTokens : undefined,
    threshold: compactConfig.threshold_tokens,
  });
  return true;
}

/**
 * Keep the size a conversation starts from after a compaction, from the first
 * model call that shows it. The CLI's own figure for it is far too low (it
 * said 87k where the next call measured 187k, 2026-12-29), so it is measured.
 * After the marks above, which clear it.
 */
export function noteContextFloor(
  store: Pick<StateStore, "measureContextFloor">,
  sessionKey: SessionKey,
  result: { firstCallContextTokens?: number },
  config: Config,
): void {
  const floor = result.firstCallContextTokens;
  if (!floor || !store.measureContextFloor(sessionKey, floor)) return;
  const threshold = config.claude.auto_compact.threshold_tokens;
  // What is left after a compaction is most of what sets it off: no trigger
  // fixes that, and the summary or the prompt has grown.
  const high = floor > threshold * HIGH_FLOOR_RATIO;
  log[high ? "warn" : "debug"](
    "compaction",
    high ? "little room: the conversation starts out large" : "measured",
    {
      session: shortSession(sessionKey),
      starts_at: humanCount(floor),
      compacts_at: humanCount(compactTrigger(threshold, floor)),
    },
  );
}

const HIGH_FLOOR_RATIO = 0.75;

/**
 * A turn that used the screen gives it up when it ends, and its computer-use
 * server quits the apps it opened (sessions/screen-lock.ts). Every turn,
 * whatever started it and whichever backend ran it, ends in runModel.
 */
export function releaseScreen(config: Config, sessionKey: string): void {
  try {
    const outcome = endScreenHold(screenLockPath(resolve(config.paths.data_dir)), sessionKey);
    if (outcome === "signalled") {
      log.info("computer", "turn ended; releasing the screen", { session: sessionKey });
    } else if (outcome === "cleared") {
      log.info("computer", "turn ended; cleared a screen lock whose server had exited", {
        session: sessionKey,
      });
    }
  } catch (err) {
    log.warn("computer", "could not release the screen", {
      session: sessionKey,
      err: (err as Error).message,
    });
  }
}

/**
 * A turn is starting: record what started it for the computer-use safety
 * check (sessions/turn-origin.ts), which cannot otherwise tell a message that
 * arrived during a scheduled turn from one that started a turn of its own.
 */
export function noteScreenTurn(config: Config, sessionKey: string, cronJob: string | null): void {
  // The mirror tools read it too: what a schedule puts up is not an answer.
  const mirror = (config as { mirror?: { enabled?: boolean } }).mirror?.enabled;
  if (!config.computer_use?.enabled && !mirror) return;
  try {
    noteTurnStart(resolve(config.paths.data_dir), sessionKey, cronJob);
  } catch (err) {
    log.warn("computer", "could not record what started the turn", {
      session: sessionKey,
      err: (err as Error).message,
    });
  }
}

/**
 * A thread the provider refused is never resumed again. Resuming re-sends the
 * same history, which is what was judged, so it fails the same way every time
 * (Codex: 10 of 10 on 2026-10-02, recovery retrying it every 30 minutes for
 * 3h+; Claude: four turns running on 2026-10-23). Forget the stored id so the
 * next turn cold-starts with the recent chat, and strip it from the result:
 * callers persist a failed turn's thread id, which would put the refused
 * thread straight back. A warm Claude worker goes too: it holds the refused
 * history in memory, and the pool reuses a session's worker whatever id the
 * next spawn asks for.
 *
 * No retry here: this turn's envelope was built for a resume and carries no
 * history, so a cold retry would answer without the conversation. Recovery
 * answers on the fresh thread, with the recent chat in its envelope.
 */
export async function dropRefusedThread(
  result: RunResult,
  priorId: string | null,
  store: Pick<StateStore, "setModelSession">,
  sessionKey: SessionKey,
  backend: ModelBackend,
): Promise<RunResult> {
  if (result.ok || classifyError(result.error) !== "thread_refused") return result;
  log.warn("model", "provider refused the thread — next turn starts a fresh one", {
    session: sessionKey,
    backend,
    thread_id: result.claudeSessionId ?? priorId ?? undefined,
  });
  if (backend === "claude") await evictWarmWorker(sessionKey, "provider refused the thread");
  store.setModelSession(sessionKey, null, backend);
  return { ok: false, error: result.error };
}

/** The model a session runs on, and which CLI that model belongs to. */
function sessionModel(sessionKey: SessionKey, config: Config) {
  const profile = modelProfileForSession(sessionKey, config);
  return { profile, backend: backendForModel(profile.model) };
}

/** What runModel will do with this session's stored model conversation. */
function sessionTransition(
  sessionKey: SessionKey,
  config: Config,
  store: StateStore,
  nowMs = Date.now(),
) {
  const { profile, backend } = sessionModel(sessionKey, config);
  const existing = store.getSession(sessionKey);
  const transition: ThreadPlan = planThread(
    {
      sessionId: existing?.claudeSessionId ?? null,
      backend: existing?.sessionBackend ?? null,
      promptHash: existing?.systemPromptHash ?? null,
      modelThreads: existing?.modelThreads ?? null,
    },
    backend,
    nowMs,
    {
      maxParkedMs: (config.behavior?.session_idle_hours ?? 0) * 3_600_000,
      // A thread is carried on only if its first turn back can be shown
      // everything it missed.
      canCarry: (sinceMs) =>
        existing !== null && gapFits(readThreadGap(sessionKey, existing.chatGuid, sinceMs)),
    },
  );
  const promptHash = transition.write ? transition.write.promptHash : existing?.systemPromptHash;
  const cold =
    transition.sessionId === null ||
    (backend === "codex" &&
      codexPersonaChanged(transition.sessionId, promptHash, promptFingerprint(sessionKey, config)));
  return { profile, backend, transition, cold };
}

/**
 * Put a conversation on the thread of the CLI its next turn runs on. When
 * that is the CLI it is already on, nothing happens. Otherwise the outgoing
 * thread is set aside and this CLI's own is carried on if it has one that
 * can be caught up (src/model/thread-park.ts); if not, the turn starts a new
 * one. runModel does this for every turn. The inbound pipeline does it
 * first, before anything of its own writes the row: it used to clear the
 * thread there, which left nothing to set aside.
 */
export async function enterModelThread(
  sessionKey: SessionKey,
  config: Config,
  store: StateStore,
): Promise<ReturnType<typeof sessionTransition>> {
  const entered = sessionTransition(sessionKey, config, store);
  const { transition, backend, profile } = entered;
  if (!transition.switched || !transition.write) return entered;
  if (transition.priorBackend === "claude") {
    await evictWarmWorker(sessionKey, `provider switch to ${backend}`);
  }
  store.switchModelThread(sessionKey, transition.write);
  log.info(
    "model",
    transition.restored
      ? "provider switch → its own thread carried on"
      : "provider switch → cold session",
    {
      session: sessionKey,
      from: transition.priorBackend,
      to: backend,
      model: profile.model,
    },
  );
  return entered;
}

/**
 * Whether runModel will start this session without its model conversation:
 * nothing stored, or a provider switch that drops it. The inbound pipeline
 * decides this for itself before it builds its envelope. Turns that build
 * their own envelope (scheduled events, proactive fires) ask here, so a cold
 * start carries the recent thread instead of only the event text.
 */
export function startsCold(sessionKey: SessionKey, config: Config, store: StateStore): boolean {
  return sessionTransition(sessionKey, config, store).cold;
}

/** What `showWhatThreadMissed` found, for `settleWhatThreadMissed`. */
export type MissedByThread = {
  input: RunInput;
  /** The thread was carried on and is owed everything since this moment. */
  behindSinceMs: number | null;
  /** The thread this turn resumes, or null when it starts a new one. */
  resumesThread: string | null;
  /** What it missed was read (and added to the envelope when not empty). */
  shown: boolean;
};

/**
 * Open the envelope of a carried-on thread's first turn back with what was
 * said while it was set aside. A turn that starts a new thread is left as it
 * is: it opens with the recent conversation already.
 */
export function showWhatThreadMissed(input: RunInput, store: StateStore): MissedByThread {
  const none = { input, behindSinceMs: null, resumesThread: null, shown: false };
  if (input.ownSession === true) return none;
  const row = store.getSession(input.sessionKey);
  const behindSinceMs = readModelThreads(row?.modelThreads).behindSinceMs;
  const resumesThread = input.freshSession === true ? null : (row?.claudeSessionId ?? null);
  if (!row || behindSinceMs === null || !resumesThread) {
    return { ...none, behindSinceMs, resumesThread };
  }
  const gap = readThreadGap(input.sessionKey, row.chatGuid, behindSinceMs, input.gapUntilMs);
  if (!gap) return { input, behindSinceMs, resumesThread, shown: false };
  if (gap.lines.length === 0) return { input, behindSinceMs, resumesThread, shown: true };
  log.info("model", "a carried-on thread is shown what it missed", {
    session: input.sessionKey,
    lines: gap.lines.length,
    since: new Date(behindSinceMs).toISOString(),
  });
  return {
    input: {
      ...input,
      envelope: `${aside(threadGapBlock(gap, behindSinceMs))}\n\n${input.envelope}`,
    },
    behindSinceMs,
    resumesThread,
    shown: true,
  };
}

/**
 * Stop owing a thread what it missed once a turn has shown it, or once the
 * turn ran on a new thread instead. A turn that failed, and one whose gap
 * could not be read, leave it owed to the next.
 */
export function settleWhatThreadMissed(
  store: StateStore,
  sessionKey: SessionKey,
  missed: MissedByThread,
  result: { ok: boolean; claudeSessionId?: string },
): void {
  if (!result.ok || missed.behindSinceMs === null) return;
  const newThread =
    missed.resumesThread === null ||
    (Boolean(result.claudeSessionId) && result.claudeSessionId !== missed.resumesThread);
  if (!missed.shown && !newThread) return;
  const threads = readModelThreads(store.getSession(sessionKey)?.modelThreads);
  store.setModelThreads(sessionKey, writeModelThreads({ ...threads, behindSinceMs: null }));
}

// Watch callbacks run outside the model call's async context. A fresh
// turn owns this conversation's lock, but has separate visibility.
const freshRuns = new Map<SessionKey, object>();
export function activeFreshRun(sessionKey: SessionKey): object | undefined {
  return freshRuns.get(sessionKey);
}

/**
 * Shared turn entry point. Model selection remains where it always was in
 * config; only the effective model name decides which installed CLI runs it.
 */
export async function runModel(
  rawInput: RunInput,
  config: Config,
  store: StateStore,
): Promise<ModelRunResult> {
  // Nobody blocked is worked for, whatever asked for the turn. Worded, like
  // the refusal below, so that no caller alerts on it or tries it again.
  if (isBlocked(rawInput.sessionKey)) {
    log.info("blocked", "turn not started", { session: rawInput.sessionKey });
    return {
      ok: false,
      error: "This person is blocked ([allowlist] blocked), so nothing runs for them.",
    } as ModelRunResult;
  }

  // A chat the security watch paused starts no turn until the operator
  // answers the alert (OK or UNDO) or runs `edmund watch resume`. Worded so
  // that no caller reads it as an outage to alert on or a failure to retry.
  // Only a watch that enforces pauses anything: in any other mode a pause
  // still on file was left by an earlier one, and holds nobody.
  const paused =
    config.watch?.mode === "enforce"
      ? pausedReason(config.paths.data_dir, rawInput.sessionKey)
      : null;
  if (paused) {
    log.warn("model", "turn not started: chat paused by the security watch", {
      session: rawInput.sessionKey,
    });
    return {
      ok: false,
      error: "This chat is paused by the security watch until the operator answers its alert.",
    } as ModelRunResult;
  }

  // A run in its own session (a fresh scheduled job) touches none of the
  // conversation's model session: no switch, no stored id, no marks.
  const own = rawInput.ownSession === true;
  const { backend, transition, cold } = own
    ? sessionTransition(rawInput.sessionKey, config, store)
    : await enterModelThread(rawInput.sessionKey, config, store);

  let input = rawInput;
  if (!own && cold && (transition.switched || transition.sessionId !== null)) {
    input = { ...rawInput, freshSession: true };
  }
  // A thread that was carried on is shown what it missed before anything
  // else in its first turn back.
  const missed = showWhatThreadMissed(input, store);
  input = missed.input;
  const leaveIt = leaveItNote(rawInput.sessionKey);
  if (leaveIt) input = { ...input, envelope: `${aside(leaveIt)}\n\n${input.envelope}` };

  noteScreenTurn(config, rawInput.sessionKey, rawInput.cronJob ?? null);
  // The relay tools read this when the model calls them (relay/relay.ts).
  // Turns of one session run under its lock, so this is the running turn's.
  store.setTurnDepth(rawInput.sessionKey, rawInput.inboundDepth ?? 0, rawInput.senderHandle);
  const startedAtMs = Date.now();
  let result: RunResult;
  if (own) freshRuns.set(rawInput.sessionKey, {});
  try {
    result =
      backend === "codex"
        ? await runCodex(input, config, store)
        : await runClaude(input, config, store);
  } finally {
    if (own) freshRuns.delete(rawInput.sessionKey);
    releaseScreen(config, rawInput.sessionKey);
  }
  if (own) return { ...result, backend };
  result = await dropRefusedThread(
    result,
    transition.sessionId,
    store,
    rawInput.sessionKey,
    backend,
  );

  if (result.claudeSessionId !== undefined) {
    store.setModelSession(rawInput.sessionKey, result.claudeSessionId, backend);
  } else {
    store.setSessionBackend(rawInput.sessionKey, backend);
  }
  // Everything before the turn started was in front of the model.
  if (result.ok) store.markModelTurn(rawInput.sessionKey, startedAtMs);
  settleWhatThreadMissed(store, rawInput.sessionKey, missed, result);
  // A new model conversation holds only what its first envelope carried, as
  // a compacted one holds only the re-injected thread: recall's edge of
  // verbatim sight moves to its start either way (recallSightSince).
  if (result.ok && result.claudeSessionId && result.claudeSessionId !== transition.sessionId) {
    store.markCompacted(rawInput.sessionKey, startedAtMs);
  }
  if (result.ok) noteContextFloor(store, rawInput.sessionKey, result, config);
  return { ...result, backend };
}

/**
 * Start the worker a session's next turn will use, before there is a turn, so
 * the turn does not wait for the CLI and its tools to load. Makes no model
 * call and changes nothing stored. `idleHours` as the turn pipeline has it: a
 * thread idle that long starts over, and so must the worker waiting for it.
 */
export async function prepareModel(
  input: RunInput,
  config: Config,
  store: StateStore,
): Promise<void> {
  const key = input.sessionKey;
  if (isBlocked(key)) return;
  if (config.watch?.mode === "enforce" && pausedReason(config.paths.data_dir, key)) return;
  const { backend, transition } = sessionTransition(key, config, store);
  if (backend !== "claude" || transition.switched) return;
  const stale = isSessionStale(store.getSession(key), config.behavior.session_idle_hours);
  await runClaude({ ...input, prepareOnly: true, freshSession: stale }, config, store);
}

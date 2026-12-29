import { humanCount, humanMs, log, shortSession } from "../util/log.ts";

/**
 * Auto-compaction trigger.
 *
 * When a session's cached prefix grows past `threshold_tokens` (per the
 * `cache_read_input_tokens` / `cache_creation_input_tokens` Claude Code
 * reports on `result ok`), channels/compaction.ts injects Claude Code's
 * built-in `/compact` slash command into the warm worker's stdin via
 * `compactWarmSession()` (see src/claude/runner.ts and
 * WorkerPool.compactIfWarm in src/claude/pool.ts). That path compacts
 * the persistent JSONL in place and the session keeps running — no
 * cold-spawn, no homemade summarizer, no amnesia.
 *
 * This file used to host a fallback summarizer that spawned `claude -p`
 * to produce a brief, stashed it in compaction_state, and injected it
 * into the next cold envelope. It was lossy and caused total-amnesia
 * bugs when the 90s timeout fired. Removed 2026-05-17 after the
 * `/compact` path was proven.
 */

export type IterationUsage = {
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  input_tokens?: number;
};

export type CompactUsage = IterationUsage & {
  /** Per-API-call usage on the `result` event. Verified on CLI 2.1.220
   *  (2026-07-28, both `-p` one-shot and stream-json worker modes): the
   *  top-level token fields SUM every API call of the turn's tool loop,
   *  while `iterations` held a SINGLE entry matching the LAST call —
   *  not one entry per call as the name suggests. Treated here as "any
   *  entries present are real per-call numbers; take the max", which is
   *  correct for both the observed single-entry shape (the last call is
   *  the largest — context grows monotonically within a turn) and a
   *  future true per-call shape. */
  iterations?: IterationUsage[];
};

/** One API call's context size: cache_read (reused prefix) +
 *  cache_creation (newly cached prefix) + input_tokens (uncached
 *  suffix) are disjoint segments of the same request. */
export function iterationContextTokens(u: IterationUsage): number {
  return (
    (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.input_tokens ?? 0)
  );
}

/**
 * Best usage-derived estimate of the turn's real context size: the
 * largest single API call from `iterations` when present; otherwise the
 * turn totals with the historical max(read, create+input) formula —
 * exact for single-call turns, overcounts multi-tool turns (each
 * round-trip re-reads the prefix and the totals sum them).
 *
 * Prefer a measured per-call max from the streamed `assistant` events
 * (see worker.ts/runner.ts) over this — `iterations` is an undocumented
 * shape that already changed meaning once.
 */
export function contextTokens(usage: CompactUsage | undefined): number {
  if (!usage) return 0;
  const its = usage.iterations;
  if (its && its.length > 0) {
    let max = 0;
    for (const it of its) {
      const size = iterationContextTokens(it);
      if (size > max) max = size;
    }
    return max;
  }
  const read = usage.cache_read_input_tokens ?? 0;
  const create = usage.cache_creation_input_tokens ?? 0;
  return Math.max(read, create + (usage.input_tokens ?? 0));
}

/**
 * What a summary is asked to keep, by the harness's own `/compact` and, through
 * a `PreCompact` hook (scripts/pre-compact-instructions.ts), by the CLI's.
 *
 * It has a length, because without one each summary carried the last one
 * forward and added to it: 131,831 characters in one conversation on
 * 2026-12-29, about 58,000 tokens in front of every later turn, 327 s to
 * write, and the next compaction eleven minutes on. What it leaves out is on
 * disk (work-record.ts) and the model is told where.
 *
 * Measured the same day on three real conversations, 30 questions each on
 * what had been said and done, answered from what each summary left in the
 * context: 80 of 90 fully right with the old text, 83 and 85 with this one
 * and the record, 76 with a shorter one and no record; none wrong in any.
 * Change it only against a test like that one.
 *
 * Two sentences were paid for. "The exact text" (2026-10-26): a summary that
 * kept the path of a draft in place of the post the operator had published led
 * the next reply to rebuild the post from the draft. "Every verdict with its
 * reason" (2026-12-14): "looked into X" without "and it was a dead end" is how
 * a lead ruled out at 01:56 was found again at 10:35 as new.
 */
export const COMPACT_INSTRUCTIONS = `Write what the coming days of this conversation need, not an archive of it. Just before this compaction the whole stretch is saved to a file you can search, every message stays searchable (search_history, semantic_search), and the latest messages and your own notes are added back under the summary. Point to those instead of repeating them.

Length: about 6,000 words for the whole summary and never more than 7,000, however long the conversation was. If it opens with an earlier summary, rewrite that one down to what still matters. Do not carry it forward and add to it.

In full:
- Each open task: what was asked, in the person's own words; its exact state; every step left, in order, with the commands, ids, links and file paths they use; the limits set on it; why it is waiting, if it is.
- Each standing instruction, correction and preference still in force, in their words, with its reason and its exceptions. Whatever would hurt someone, break something, cost money or reach the wrong person if it were forgotten is written out here whole, never replaced by a pointer.
- The exact text of anything drafted or approved and not yet sent.

In a line or two each:
- Every verdict with its reason: ruled out, found wrong, turned down, already known, already told. None of it may be found again as new.
- Every finished task, however small: what it was, how it ended with the names, numbers and prices that mattered, how it was received, what is still unchecked, and the link or path of the result.

Leave out: raw tool output, the steps of finished work, errors already dealt with, drafts that were replaced, and any list of all the messages (write "in the thread" under that heading).`;

/**
 * A compaction Claude Code reported on its stream. The harness's own
 * `/compact` arrives as `manual`; the CLI compacting by itself mid-turn
 * (CLAUDE_CODE_AUTO_COMPACT_WINDOW) arrives as `auto`.
 */
export type CompactionEvent = {
  trigger: "auto" | "manual";
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  atMs: number;
};

/**
 * Read a `{type:"system", subtype:"compact_boundary"}` stream event.
 *
 * Until 2026-10-29 both stream parsers ignored it, so the harness never
 * learned of the CLI's own compactions: 108 of the 155 in the operator's DM from
 * 10-12 to 10-29. Recall's boundary went stale, and the per-call context
 * max still held the pre-compaction size, so the harness compacted the
 * freshly compacted conversation again: 31 of 60 harness compactions in one
 * session ran on a context already under 190k (measured from the
 * transcript's compact_boundary rows).
 */
export function compactionFromEvent(evt: unknown, atMs = Date.now()): CompactionEvent | null {
  if (typeof evt !== "object" || evt === null) return null;
  const e = evt as { type?: unknown; subtype?: unknown; compact_metadata?: unknown };
  if (e.type !== "system" || e.subtype !== "compact_boundary") return null;
  const meta = (e.compact_metadata ?? {}) as {
    trigger?: unknown;
    pre_tokens?: unknown;
    post_tokens?: unknown;
    duration_ms?: unknown;
  };
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return {
    trigger: meta.trigger === "manual" ? "manual" : "auto",
    preTokens: num(meta.pre_tokens),
    postTokens: num(meta.post_tokens),
    durationMs: num(meta.duration_ms),
    atMs,
  };
}

/** The one line a finished compaction leaves in the log, whoever started it. */
export function logCompaction(sessionKey: string, c: CompactionEvent): void {
  log.info("compaction", "done", {
    session: shortSession(sessionKey),
    by: c.trigger === "manual" ? "harness, between turns" : "cli, in the middle of a turn",
    before: c.preTokens !== undefined ? humanCount(c.preTokens) : undefined,
    took: c.durationMs !== undefined ? humanMs(c.durationMs) : undefined,
  });
}

/**
 * The per-call context max to carry on after a compaction: what the CLI says
 * the conversation now holds, or nothing until the next call measures it.
 * Calls from before the boundary describe a conversation that no longer
 * exists.
 */
export function contextAfterCompaction(c: CompactionEvent): number {
  return c.postTokens ?? 0;
}

/**
 * Decide whether the turn that just finished should trigger a compact.
 * Pure: tests can call this with synthetic usage shapes.
 *
 * `measuredContextTokens` is the per-call max the worker/runner tracked
 * from streamed assistant-event usage — the most reliable signal, exact
 * on every CLI version that streams events. When absent (0/undefined),
 * fall back to the usage-derived estimate (see contextTokens).
 *
 * `compactedThisTurn`: the conversation was compacted during the turn, so
 * the measured max covers only what came after, and a zero means no call
 * followed. The usage totals still sum every call before the boundary, so
 * they are no fallback then.
 *
 * Comparing the turn-total cache reads instead tripped compacts at ~13%
 * of the threshold on tool-heavy turns (observed 2026-07-28: 10
 * round-trips summing to 1.03M reads over a 107k context).
 */
export function shouldCompact(
  usage: CompactUsage | undefined,
  cfg: { enabled: boolean; threshold_tokens: number },
  measuredContextTokens?: number,
  compactedThisTurn = false,
): boolean {
  if (!cfg.enabled) return false;
  const measured = measuredContextTokens ?? 0;
  if (compactedThisTurn) return measured >= cfg.threshold_tokens;
  const ctx = measured > 0 ? measured : contextTokens(usage);
  return ctx >= cfg.threshold_tokens;
}

/**
 * How long a tripped compaction waits for the conversation to go quiet, and
 * the size at which it stops waiting.
 *
 * It used to start the moment the turn that crossed the threshold ended,
 * which is when a follow-up is most likely: 14 of 80 were aborted by an
 * incoming message (30 of 122 over 16 days), and an aborted one recycles the
 * worker and throws its work away. Now it waits for 90 s with no new turn in
 * the conversation; one that starts cancels the wait, and its own end trips
 * the threshold again. A conversation that never pauses would grow without
 * bound, so at 25% over the threshold it compacts at once, as before.
 */
export const COMPACT_QUIET_MS = 90_000;
const COMPACT_FORCE_RATIO = 1.25;

export function compactNowOrQuiet(contextTokens: number, thresholdTokens: number): "now" | "quiet" {
  return contextTokens >= thresholdTokens * COMPACT_FORCE_RATIO ? "now" : "quiet";
}

/**
 * Where the CLI compacts by itself, in the middle of a reply: well past the
 * size at which the harness stops waiting, so that it is the last resort.
 *
 * It was a constant (250,000, which fires at 217k) beside a threshold of 200k
 * that is the operator's to set. The harness then had 17k tokens and 90 s of
 * quiet to act in before the CLI did, and its own "now" at 250k could never
 * be reached: from 2026-12-21 to 25 the CLI compacted 344 times in
 * the middle of 146 turns, about a minute each, and the harness 59 times.
 * Replayed over those turns, 300k interrupts 40 replies where 217k did 98,
 * with a third fewer compactions and the same cost: a cached token is read at
 * a twentieth of the input price at any length.
 */
const CLI_COMPACT_RATIO = 1.5;
/** The CLI compacts this far below the window it is given (measured on
 *  2.1.358: 67,442 at 100,000 and 299,670 at 333,000; 358 live ones at
 *  250,000 centred on 219k). */
const CLI_COMPACT_RESERVE_TOKENS = 33_000;
/** For a deployment that leaves the harness's threshold at its default, 800k. */
const CLI_COMPACT_MAX_TOKENS = 300_000;

/** A smaller window than this is not taken, and the CLI falls back to its own. */
const CLI_COMPACT_MIN_WINDOW = 100_000;

/** Where the CLI compacts by itself, for the harness's own threshold. */
function cliCompactAt(thresholdTokens: number): number {
  return Math.min(Math.round(thresholdTokens * CLI_COMPACT_RATIO), CLI_COMPACT_MAX_TOKENS);
}

/** `CLAUDE_CODE_AUTO_COMPACT_WINDOW` for the harness's own threshold. */
export function cliCompactWindow(thresholdTokens = Number.POSITIVE_INFINITY): number {
  return Math.max(
    cliCompactAt(thresholdTokens) + CLI_COMPACT_RESERVE_TOKENS,
    CLI_COMPACT_MIN_WINDOW,
  );
}

/**
 * How much a conversation may add before it is compacted again.
 *
 * The threshold is a size, and what is left right after a compaction is not
 * the same for every conversation: 70,000 tokens in some and 188,000 in one
 * (18 conversations, 2026-12-29), which left that one 12,000 before a
 * threshold of 200,000. A compaction that buys eleven minutes costs what one
 * that buys a day does.
 */
const COMPACT_ROOM_TOKENS = 100_000;

/**
 * The size at which this conversation is compacted: the threshold, or later
 * for one that starts high (`floor`, measured by its first call after the
 * last compaction). Never so late that the CLI gets there first: its limit is
 * for a turn that grows without a pause, and the harness stops waiting for one
 * at COMPACT_FORCE_RATIO over this.
 */
export function compactTrigger(thresholdTokens: number, floorTokens: number | null): number {
  if (!floorTokens) return thresholdTokens;
  const latest = Math.round(cliCompactAt(thresholdTokens) / COMPACT_FORCE_RATIO);
  return Math.max(thresholdTokens, Math.min(floorTokens + COMPACT_ROOM_TOKENS, latest));
}

/** One waiting compaction per conversation; a new turn cancels its own. */
export class QuietCompactions {
  private readonly waits = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly timers: {
      set: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
      clear: (t: ReturnType<typeof setTimeout>) => void;
    } = {
      set: (fn, ms) => {
        const t = setTimeout(fn, ms);
        (t as { unref?: () => void }).unref?.();
        return t;
      },
      clear: (t) => clearTimeout(t),
    },
  ) {}

  /** Run `start` once the conversation has had `ms` with no new turn. */
  wait(key: string, start: () => void, ms = COMPACT_QUIET_MS): void {
    this.cancel(key);
    const t = this.timers.set(() => {
      if (this.waits.get(key) !== t) return;
      this.waits.delete(key);
      start();
    }, ms);
    this.waits.set(key, t);
  }

  /** A turn began: the wait is off. True if there was one. */
  cancel(key: string): boolean {
    const t = this.waits.get(key);
    if (t === undefined) return false;
    this.timers.clear(t);
    this.waits.delete(key);
    return true;
  }

  waiting(key: string): boolean {
    return this.waits.has(key);
  }
}

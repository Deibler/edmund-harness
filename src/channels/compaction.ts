/**
 * When a conversation is compacted, decided in one place for every turn.
 *
 * A person's message, a scheduled job, a finished agent's result, a nudge and
 * a recovery all grow the same conversation. Until 2026-12-29 only the first
 * of them ended by asking whether it had grown too large. Scheduled turns
 * never asked: 181 of them ended past the threshold in five days with nothing
 * done about it, and 107 of the 150 compactions the CLI then had to make in
 * the middle of a reply were in scheduled turns. So a turn of any kind calls
 * `turnBegan`, and `startIfWanted` with what `compactionWanted` made of its
 * result, and nothing else in the harness starts a compaction.
 *
 * Claude compacts in place (`/compact` into the warm worker). Codex has no
 * equivalent and forgets its thread instead (`reanchorCodexIfNeeded`).
 */
import {
  COMPACT_QUIET_MS,
  QuietCompactions,
  compactNowOrQuiet,
  compactTrigger,
  contextTokens,
  shouldCompact,
} from "../claude/auto-compact.ts";
import { compactWarmSession } from "../claude/warm-pool.ts";
import type { Config } from "../config/config.ts";
import * as intSettings from "../integrations/settings.ts";
import { type ModelRunResult, compactConfigFor, dropRefusedThread } from "../model/runner.ts";
import { markSubjectCompacted, snapshotPathFor } from "../model/subject-freeze.ts";
import { isVoiceLive } from "../sessions/call-binding.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { SessionLocks } from "../sessions/locks.ts";
import type { StateStore } from "../sessions/store.ts";
import { recordCompaction } from "../spend/ledger.ts";
import { humanCount, humanMs, log, shortSession } from "../util/log.ts";
import { clearCompact, registerCompact } from "./compact-gate.ts";
import { peekPending } from "./session-queue.ts";

export type CompactionDeps = {
  config: Config;
  state: StateStore;
  /** Absent in fixtures that build no lock table; then nothing is started. */
  locks?: Pick<SessionLocks, "withLock">;
  /** Messages already waiting for a turn of this conversation. */
  queuedCount?: (key: SessionKey) => number;
};

const quiet = new QuietCompactions();
/** Conversations over their size that have been said to be, once. */
const saidOver = new Set<SessionKey>();

/** A turn began: a compaction waiting for this conversation to go quiet is off. */
export function turnBegan(key: SessionKey): void {
  if (quiet.cancel(key)) {
    log.debug("compaction", "the conversation went on; it will wait again", {
      session: shortSession(key),
    });
  }
}

const MIRROR_COMPACT_ROOM_TOKENS = 30_000;

/** What a finished turn asks for, or null. Read it while the result is at hand. */
export type CompactionWanted = { context: number; trigger: number };

export function compactionWanted(
  key: SessionKey,
  result: ModelRunResult,
  deps: Pick<CompactionDeps, "config" | "state">,
): CompactionWanted | null {
  if (!result.ok || result.backend !== "claude") return null;
  const cfg = compactConfigFor("claude", deps.config);
  const floor = deps.state.getContextFloor(key);
  // The mirror answers out loud, so it is kept far smaller than a text thread.
  // One that already starts large is given room above where it starts.
  const mirror = intSettings.mirror(deps.config);
  const trigger =
    key === mirror.session_key && mirror.compact_at_tokens
      ? Math.max(mirror.compact_at_tokens, (floor ?? 0) + MIRROR_COMPACT_ROOM_TOKENS)
      : compactTrigger(cfg.threshold_tokens, floor);
  const compacted = (result.compactions?.length ?? 0) > 0;
  const sized = { ...cfg, threshold_tokens: trigger };
  if (!shouldCompact(result.usage, sized, result.contextTokens, compacted)) {
    saidOver.delete(key);
    return null;
  }
  return { context: result.contextTokens ?? contextTokens(result.usage), trigger };
}

/**
 * Act on it. Safe to call inside the turn's section of the lock: what it
 * starts takes a section of its own behind it, and is not waited for.
 */
export function startIfWanted(
  key: SessionKey,
  wanted: CompactionWanted | null,
  deps: CompactionDeps,
): void {
  if (!wanted) return;
  // One line when a conversation goes over, not one for every turn it stays
  // over: a busy chat can be over for a dozen turns before it goes quiet.
  if (!saidOver.has(key)) {
    saidOver.add(key);
    log.info("compaction", "over its size; compacting at the next quiet moment", {
      session: shortSession(key),
      context: humanCount(wanted.context),
      trigger: humanCount(wanted.trigger),
    });
  }
  // Never mid-call: compacting recycles the worker, and the caller would
  // hear a cold start. The first turn after the call asks again.
  if (isVoiceLive(key)) return;
  if (compactNowOrQuiet(wanted.context, wanted.trigger) === "now") compactSoon(key, deps);
  else quiet.wait(key, () => compactSoon(key, deps), COMPACT_QUIET_MS);
}

/**
 * Run `/compact` in a section of the conversation's lock of its own.
 *
 * Not inside the turn's section: the lock is what orders a conversation's
 * turns, and a compaction takes a minute or more. It gives way to real work
 * twice over: it does not start while a message is waiting, and one that
 * arrives while it runs aborts it (compact-gate.ts), which recycles the
 * worker, so that message starts cold on the conversation as it was.
 */
function compactSoon(key: SessionKey, deps: CompactionDeps): void {
  const { locks, config, state } = deps;
  if (!locks) return;
  const dataDir = config.paths.data_dir;
  void locks
    .withLock(key, async () => {
      if ((deps.queuedCount?.(key) ?? 0) > 0 || peekPending(key, dataDir).length > 0) return;
      const controller = registerCompact(key);
      try {
        const done = await compactWarmSession(key, controller.signal);
        // No warm worker: a cold start would write the whole conversation to
        // the cache only to summarise it. The next turn asks again.
        if (!done) return;
        if (done.ok) {
          state.markCompacted(key);
          markSubjectCompacted(snapshotPathFor(dataDir, key));
          recordCompaction(dataDir, key, "applied");
          saidOver.delete(key);
          return;
        }
        const aborted = controller.signal.aborted;
        recordCompaction(dataDir, key, aborted ? "aborted" : "failed");
        if (aborted) {
          log.info("compaction", "stopped for a message that arrived", {
            session: shortSession(key),
            after: humanMs(done.durationMs),
          });
          return;
        }
        // The conversation stays usable at its size, and the next turn asks again.
        log.warn("compaction", "failed", {
          session: shortSession(key),
          after: humanMs(done.durationMs),
          error: done.error,
        });
        // Except a refusal: summarising re-sends the history that was judged,
        // so every retry fails the same way while the conversation grows.
        await dropRefusedThread(done, null, state, key, "claude");
      } finally {
        clearCompact(key, controller);
      }
    })
    .catch((err) => {
      log.error("compaction", "threw", {
        session: shortSession(key),
        err: (err as Error).message,
      });
    });
}

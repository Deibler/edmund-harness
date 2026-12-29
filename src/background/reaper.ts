import type { CronStore } from "../cron/store.ts";
import type { BgJobStore } from "./store.ts";
import { wakeForToolJob } from "./wake-up.ts";

/**
 * Daemon-level reaper for background tool jobs. Catches runners that
 * crashed or never started, so the parent session never sits waiting on a
 * wake-up that will never come.
 *
 * Fires a "failed" cron wake-up for each reaped job so the model is
 * re-invoked and can apologize / retry.
 */
export function reapStuckBgJobs(
  store: BgJobStore,
  crons: CronStore,
  opts: {
    pendingStaleMs: number;
    runningStaleMs: number;
    /** Lower bound on missing-wake recovery age — give the normal path
     *  time to stamp before recovering. Default 60s. */
    missingWakeMinAgeMs?: number;
    /** Upper bound — never recover wakes for jobs that finished more
     *  than this long ago. Default 1h. The user has moved on; a wake
     *  message arriving hours later is spam. */
    missingWakeMaxAgeMs?: number;
  },
): void {
  // Never started, or crashed on the way.
  for (const j of store.listStuck(opts)) {
    try {
      const age = Math.round((Date.now() - j.createdAt) / 1000);
      const reason = `reaped by daemon (stuck in ${j.status} for ${age}s)`;
      store.finish(j.id, "failed", null, null, reason);
      console.warn(`[bg-jobs] reaper: ${j.id} ${j.toolName} → failed (${reason})`);
      wakeForToolJob(store, crons, j.id);
    } catch (err) {
      console.error(`[bg-jobs] reaper: failed to handle ${j.id}: ${String(err).slice(0, 200)}`);
    }
  }

  // Finished, but the runner died before it could wake the conversation.
  // Bounded on both sides: under a minute the runner may still be about to,
  // and after an hour a late "your image is ready" is only noise (and a
  // migration that missed its backfill could otherwise re-fire hundreds of
  // old rows, as on 2026-05-18).
  const missed = store.listFinishedMissingWake({
    minAgeMs: opts.missingWakeMinAgeMs ?? 60_000,
    maxAgeMs: opts.missingWakeMaxAgeMs ?? 60 * 60 * 1000,
  });
  for (const j of missed) {
    try {
      if (!wakeForToolJob(store, crons, j.id)) continue;
      console.warn(`[bg-jobs] reaper: ${j.id} ${j.toolName} had finished without waking anyone`);
    } catch (err) {
      console.error(
        `[bg-jobs] reaper: failed to recover missed wake ${j.id}: ${String(err).slice(0, 200)}`,
      );
    }
  }
}

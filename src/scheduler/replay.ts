/**
 * Fires the last daemon left unfinished, launched again at the next start.
 *
 * A job is marked fired before its turn runs (scheduler.ts), so a daemon
 * that stops or dies mid-turn never fires it a second time. On its own that
 * lost the fire: a reminder, a sub-agent's result or a background job's
 * result that was being handled when the daemon went down was never handled.
 * The store keeps a record of every fire from the moment it is handed on
 * until it ends; whatever is still there before the scheduler starts was cut
 * off, and is launched again here.
 *
 * Bounded, because the turn that was running may be why the daemon died: a
 * fire is launched again at most MAX_FIRE_REPLAYS times. A fire whose turn
 * had run to its end is not run again, since only delivery was left and a
 * second turn would say it twice.
 */
import type { CronStore, FireInFlight } from "../cron/store.ts";
import type { CronJob } from "../cron/types.ts";
import { isBrownNoseEvent } from "../ghost/queue.ts";
import { log } from "../util/log.ts";
import { classifyEvent } from "./fire.ts";
import type { FireContext } from "./scheduler.ts";

/** How many times one fire is launched again after being cut off. */
export const MAX_FIRE_REPLAYS = 2;

/** Why a fire that was cut off is not launched again; null when it is. */
export function whyNotReplayed(fire: FireInFlight): string | null {
  if (fire.ran) return "its turn had run to its end";
  // Both are made again by what made them, when they are still wanted: the
  // ghost's next look at the chat, and the recovery sweep.
  if (isBrownNoseEvent(fire.job.systemEvent)) return "a nudge is made again if still wanted";
  if (classifyEvent(fire.job.systemEvent) === "recovery") {
    return "the recovery sweep asks again if still needed";
  }
  if (fire.replays >= MAX_FIRE_REPLAYS) return `cut off ${fire.replays + 1} times`;
  return null;
}

export function replayCutOffFires(args: {
  store: Pick<CronStore, "firesInFlight" | "endFire" | "countReplay">;
  relaunch: (job: CronJob, context: FireContext) => void;
}): { replayed: string[]; dropped: string[] } {
  const replayed: string[] = [];
  const dropped: string[] = [];
  for (const fire of args.store.firesInFlight()) {
    const why = whyNotReplayed(fire);
    if (why) {
      args.store.endFire(fire.fireId);
      dropped.push(fire.job.id);
      const gaveUp = fire.replays >= MAX_FIRE_REPLAYS && !fire.ran;
      log[gaveUp ? "error" : "info"]("cron", "a fire cut off by the last stop is not repeated", {
        job: fire.job.id,
        session: fire.job.sessionKey,
        kind: classifyEvent(fire.job.systemEvent),
        why,
      });
      continue;
    }
    args.store.countReplay(fire.fireId);
    replayed.push(fire.job.id);
    args.relaunch(fire.job, { cutOff: fire.began });
  }
  if (replayed.length > 0 || dropped.length > 0) {
    log.info("cron", "fires cut off by the last stop", {
      repeated: replayed.length,
      not_repeated: dropped.length,
      ids: replayed,
    });
  }
  return { replayed, dropped };
}

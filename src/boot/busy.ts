/**
 * Is the daemon in the middle of something a restart would cut off?
 *
 * A turn in progress, or a call. The call is the one that used to be missed:
 * between two of a caller's sentences no worker is mid-turn, so a check of
 * the worker pool alone read "idle" in the middle of a conversation, and the
 * memory governor restarted the daemon there (2026-11-05 to 11-11, five
 * calls). Anything that restarts the daemon or takes its attention for
 * seconds asks this, never the pool by itself.
 *
 * Every turn takes its conversation's lock, whoever started it: a message, a
 * scheduled job, a job in a session of its own (which is not in the pool), a
 * catch-up, a compaction. So the locks are asked, and have to be handed in. A
 * restart that was asked for used to count only the turns a message started,
 * and cut off two scheduled jobs mid-work on 2026-12-29.
 */

import { isWorkerPoolBusy } from "../claude/warm-pool.ts";
import { anyVoiceLive } from "../sessions/call-binding.ts";
import type { SessionLocks } from "../sessions/locks.ts";

export function daemonBusy(locks: Pick<SessionLocks, "anyBusy">): boolean {
  return locks.anyBusy() || isWorkerPoolBusy() || anyVoiceLive();
}

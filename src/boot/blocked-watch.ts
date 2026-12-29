import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { sandboxDir } from "../persona/sandbox.ts";
import { readPeriods, recordPeriods } from "../sessions/blocked-before.ts";
import { blockedPeople, isBlocked } from "../sessions/blocked.ts";
import type { SessionKey } from "../sessions/key.ts";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import { log } from "../util/log.ts";

const LOOK_EVERY_MS = 2_000;

/**
 * The moment somebody is blocked or let back in. When that was is written down
 * (sessions/blocked-before.ts), and two things are told that do not come past
 * a place that asks (sessions/blocked.ts):
 *
 *  - A turn that is already running for them is stopped, as a "stop" from
 *    them would stop it.
 *  - A quick share is a Python server of its own, which knows the folder it
 *    serves and not whose it is. It is told which folders are closed, and
 *    asks at every request (`owner_blocked` in secure_server.py).
 */
export function watchBlocked(
  dataDir: string,
  turns: ReadonlyMap<SessionKey, AbortController>,
): { look: () => void; stop: () => void } {
  let told: string | null = null;
  let periods = readPeriods();
  const look = () => {
    periods = recordPeriods(dataDir, periods);
    for (const [key, turn] of turns) {
      if (!turn.signal.aborted && isBlocked(key)) turn.abort("stopped");
    }
    const people = blockedPeople();
    const now = people.join("\n");
    if (now === told) return;
    if (told !== null || people.length > 0) log.info("blocked", "who is blocked", { people });
    // Resolved, because a share knows its folder by its real path, and both
    // `sandbox/` and what is in it may be links.
    const closed = people
      .map((handle) => sandboxDir(`imessage:dm:${handle}`))
      .filter((dir) => existsSync(dir))
      .map((dir) => realpathSync(dir));
    atomicWriteFileSync(join(dataDir, "run", "blocked-sandboxes.json"), JSON.stringify(closed));
    told = now;
  };
  const safely = () => {
    try {
      look();
    } catch (err) {
      log.warn("blocked", "could not act on who is blocked", { err: (err as Error).message });
    }
  };
  safely();
  const timer = setInterval(safely, LOOK_EVERY_MS);
  timer.unref?.();
  return { look, stop: () => clearInterval(timer) };
}

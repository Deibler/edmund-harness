import { log } from "../../../src/util/log.ts";

/** One that does not go away is said this often, in however many pages it is. */
const SAY_EVERY_MS = 60_000;
/** For each kind of failure, when it was last said and how often it came since. */
const said = new Map<string, { atMs: number; more: number }>();

/**
 * Do what a timer is for. A throw with nobody to catch it ends the process,
 * and the operator's dashboard and the portal are in it too.
 */
export function safely(what: string, act: () => void): boolean {
  try {
    act();
    return true;
  } catch (err) {
    couldNot(what, err as Error);
    return false;
  }
}

/** Log it, but not each time: a timer that keeps failing would fill the disk. */
export function couldNot(what: string, err: Error): void {
  const last = said.get(what);
  if (last && Date.now() - last.atMs < SAY_EVERY_MS) {
    last.more++;
    return;
  }
  said.set(what, { atMs: Date.now(), more: 0 });
  log.warn("webchat", `could not ${what}`, { err: err.message, more: last?.more || undefined });
}

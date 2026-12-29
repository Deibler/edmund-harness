import { readFileSync, statSync } from "node:fs";
import { log } from "./log.ts";

/** How stale an answer may be. */
const LOOK_EVERY_MS = 1_000;

let round = 0;
/** For a test that writes a file and reads it back at once. */
export const lookAgainForTest = (): void => void round++;

/**
 * What a small file says now, for something asked many times a second: looked
 * at once a second at most, and read again only when it has changed. A file
 * that is half saved or broken leaves the last good answer standing.
 */
export function liveFile<T>(where: () => string, read: (text: string, path: string) => T, none: T) {
  let value = none;
  let changedMs = 0;
  let at = "";
  let version = "";
  let lookedAt = Number.NEGATIVE_INFINITY;
  let lookedIn = round;
  return (): { value: T; changedMs: number } => {
    const path = where();
    const now = performance.now();
    if (path === at && now - lookedAt < LOOK_EVERY_MS && lookedIn === round) {
      return { value, changedMs };
    }
    // Another file altogether: what the last one said is no answer for it.
    if (path !== at) [value, changedMs, version] = [none, 0, ""];
    at = path;
    lookedAt = now;
    lookedIn = round;
    let seen = `${path}:missing`;
    try {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) return { value, changedMs };
      seen = `${path}:${stat.mtimeMs}:${stat.size}`;
      if (seen !== version) {
        value = read(readFileSync(path, "utf8"), path);
        changedMs = stat.mtimeMs;
      }
    } catch (err) {
      if (seen !== version) {
        log.warn("config", "a file could not be read; what it last said stands", {
          path,
          err: (err as Error).message.slice(0, 200),
        });
      }
    }
    version = seen;
    return { value, changedMs };
  };
}

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { atomicWriteFileSync } from "./atomic-write.ts";
import { log } from "./log.ts";

/**
 * A small file of state kept as JSON: read whole, changed, written back whole.
 *
 * Every one of these had the same reader: anything that went wrong was an
 * empty state, so that a page still rendered. The next save then wrote the
 * empty state over whatever was in the file. A write that was cut off (the
 * disk filled on 2026-12-25) is all it takes: a household's list, its notes
 * and its favorites would be gone, with nothing said.
 *
 * So a write replaces the file whole or leaves it alone, and what cannot be
 * parsed is copied aside before anybody can save over it.
 */

/**
 * What the file holds. Undefined when there is no file, or when it does not
 * parse: then its bytes are kept beside it and the log says so. A file that is
 * there and cannot be read at all is thrown: it is not an empty one.
 */
export function readJsonState(path: string): unknown {
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, "utf8");
  try {
    return JSON.parse(raw);
  } catch (err) {
    setAside(path, raw, err as Error);
    return undefined;
  }
}

export function writeJsonState(
  path: string,
  state: unknown,
  opts: { mode?: number; indent?: number } = {},
): void {
  atomicWriteFileSync(path, JSON.stringify(state, null, opts.indent ?? 2), {
    mode: opts.mode,
    maxBytes: Number.POSITIVE_INFINITY,
  });
}

/** Named by its content, so a page that reads a broken file every minute keeps one copy of it. */
function setAside(path: string, raw: string, why: Error): void {
  const copy = `${path}.unreadable-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  if (existsSync(copy)) return;
  let kept = true;
  try {
    writeFileSync(copy, raw, { mode: 0o600 });
  } catch {
    kept = false;
  }
  log.error("state-file", "a state file does not parse; it is read as empty", {
    path,
    bytes: Buffer.byteLength(raw),
    copy: kept ? copy : "could not be written",
    err: why.message,
  });
}

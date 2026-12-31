import {
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Soft cap for any single text file written via this helper. Persona
 * files (~10-50 KB healthy) and self-memory files run through here;
 * a runaway model or maintainer bug could otherwise balloon them
 * unbounded. 1 MiB is ~20x the largest healthy file we've ever seen.
 * A file that is meant to grow past it says so with `maxBytes`.
 */
const MAX_TEXT_FILE_BYTES = 1 * 1024 * 1024;

/** The file a link leads to: a rename over the link itself would replace it with a plain file. */
function behindLink(path: string): string {
  try {
    return lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
  } catch {
    return path;
  }
}

function modeOf(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * Write `body` to `path` whole or not at all: to a temp file beside it, then
 * renamed over it.
 *
 * On POSIX `rename(2)` is atomic for paths on the same filesystem, so a
 * concurrent reader sees either the old file or the new file, never a
 * half-written one, and a write that fails (a full disk, a kill) leaves the
 * old file as it was. This matters for persona files, which the live model
 * may read at any moment, and for state that is read, changed and written
 * back: there, a cut-off file is read as an empty one and the next save makes
 * that permanent.
 *
 * It does not wait for the disk (no fsync), so a power cut can still lose the
 * newest write.
 *
 * The file keeps the permissions it had. `mode` sets them, for a file that
 * holds a secret: the temp file has them from the start.
 */
export function atomicWriteFileSync(
  path: string,
  body: string | Uint8Array,
  opts: { mode?: number; maxBytes?: number } = {},
): void {
  const limit = opts.maxBytes ?? MAX_TEXT_FILE_BYTES;
  const size = typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength;
  if (size > limit) {
    throw new Error(
      `atomicWriteFileSync: refusing to write ${size}b to ${path} (limit ${limit}b). Persona/self-memory files this large indicate runaway content; trim or split before retrying.`,
    );
  }
  // The folder may not exist yet: a fresh data folder has none of its groups.
  mkdirSync(dirname(path), { recursive: true });
  const target = behindLink(path);
  const mode = opts.mode ?? modeOf(target);
  const tmp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    writeFileSync(tmp, body, mode === undefined ? {} : { mode });
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

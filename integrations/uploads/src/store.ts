import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, extname, join } from "node:path";
import { shelfName } from "../../../src/shelf/shelf.ts";
import { atomicWriteFileSync } from "../../../src/util/atomic-write.ts";
import { easternDate } from "../../../src/util/clock.ts";

/**
 * Files a person sends from a browser, at full size, into their chat's
 * sandbox. iMessage caps an attachment at 100 MB and recompresses video, and
 * the public host's tunnel refuses a request body over 100 MB, so the page
 * sends each file in CHUNK_BYTES pieces that land at their offset in one
 * partial file. A piece that fails is sent again; a page that is reloaded
 * picks the same file up where it stopped, because the upload's id is a hash
 * of the file's name, size and date.
 */

export const CHUNK_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 64 * 1024 ** 3;
/** Room left on the disk after a file is accepted. */
const KEEP_FREE_BYTES = 10 * 1024 ** 3;
const PARTIAL = ".partial";

export type Arrived = {
  sessionKey: string;
  path: string;
  name: string;
  bytes: number;
  type: string;
  /** False when this finish repeats one already done (a retried request). */
  fresh: boolean;
};

type Meta = {
  name: string;
  size: number;
  type: string;
  chunks: number;
  have: number[];
  startedMs: number;
  /** Set once the file is whole and moved into place. */
  done?: string;
};

type Fail = { error: string; status: number };
const fail = (error: string, status = 400): Fail => ({ error, status });

/* ── links ─────────────────────────────────────────────────────────────────── */

const tokensFile = (dataDir: string) => join(dataDir, "uploads", "tokens.json");

function readTokens(dataDir: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(tokensFile(dataDir), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

/** The chat's upload token, made on first use. Deleting its line kills the link. */
export function uploadToken(dataDir: string, sessionKey: string): string {
  const tokens = readTokens(dataDir);
  const existing = tokens[sessionKey];
  if (existing && /^[a-f0-9]{32}$/.test(existing)) return existing;
  const token = randomBytes(16).toString("hex");
  mkdirSync(join(dataDir, "uploads"), { recursive: true });
  atomicWriteFileSync(
    tokensFile(dataDir),
    `${JSON.stringify({ ...tokens, [sessionKey]: token }, null, 2)}\n`,
  );
  return token;
}

let cache: { file: string; mtime: number; bySession: Record<string, string> } | null = null;

/** Whose link this is, or null. Re-reads the file only when it changes. */
export function sessionForToken(dataDir: string, token: string): string | null {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const file = tokensFile(dataDir);
  if (!existsSync(file)) return null;
  const mtime = statSync(file).mtimeMs;
  if (!cache || cache.file !== file || cache.mtime !== mtime) {
    cache = { file, mtime, bySession: readTokens(dataDir) };
  }
  for (const [session, t] of Object.entries(cache.bySession)) if (t === token) return session;
  return null;
}

/* ── one file at a time, in pieces ─────────────────────────────────────────── */

export class Uploads {
  constructor(
    private dataDir: string,
    /** The folder a chat's files go to: `uploads/` in its sandbox. */
    private folderFor: (sessionKey: string) => string,
    private freeBytes: (dir: string) => number = diskFree,
  ) {}

  start(
    token: string,
    file: { name?: unknown; size?: unknown; type?: unknown; lastModified?: unknown },
  ): { id: string; chunkBytes: number; have: number[] } | Fail {
    const session = sessionForToken(this.dataDir, token);
    if (!session) return fail("This upload link is not active.", 404);
    const name = typeof file.name === "string" ? file.name.slice(0, 255) : "";
    const size = typeof file.size === "number" ? file.size : Number.NaN;
    if (!name) return fail("The file has no name.");
    if (!Number.isInteger(size) || size < 1) return fail("The file is empty.");
    if (size > MAX_FILE_BYTES) return fail("That file is over 64 GB.", 413);
    const type = typeof file.type === "string" ? file.type.slice(0, 100) : "";
    const id = createHash("sha256")
      .update(`${token}\n${name}\n${size}\n${String(file.lastModified ?? "")}`)
      .digest("hex")
      .slice(0, 24);
    const dir = this.partialDir(session);
    const existing = this.meta(session, id);
    if (existing && !existing.done) return { id, chunkBytes: CHUNK_BYTES, have: existing.have };
    // The same file picked again after it went through: nothing to send, and
    // finishing it again is a no-op rather than a second copy.
    if (existing?.done && existsSync(existing.done)) {
      return {
        id,
        chunkBytes: CHUNK_BYTES,
        have: Array.from({ length: existing.chunks }, (_, i) => i),
      };
    }
    const free = this.freeBytes(this.folderFor(session));
    if (free - size < KEEP_FREE_BYTES) {
      return fail("There isn't room for that file on Edmund's disk right now.", 507);
    }
    mkdirSync(dir, { recursive: true });
    closeSync(openSync(join(dir, `${id}.part`), "w"));
    this.saveMeta(session, id, {
      name,
      size,
      type,
      chunks: Math.ceil(size / CHUNK_BYTES),
      have: [],
      startedMs: Date.now(),
    });
    return { id, chunkBytes: CHUNK_BYTES, have: [] };
  }

  put(token: string, id: string, index: number, bytes: Uint8Array): { ok: true } | Fail {
    const session = sessionForToken(this.dataDir, token);
    if (!session) return fail("This upload link is not active.", 404);
    const m = this.meta(session, id);
    if (!m || m.done) return fail("That upload isn't open. Pick the file again.", 404);
    if (!Number.isInteger(index) || index < 0 || index >= m.chunks) return fail("No such piece.");
    const expected = index < m.chunks - 1 ? CHUNK_BYTES : m.size - CHUNK_BYTES * (m.chunks - 1);
    if (bytes.byteLength !== expected) return fail(`Piece ${index} should be ${expected} bytes.`);
    const fd = openSync(join(this.partialDir(session), `${id}.part`), "r+");
    try {
      let written = 0;
      while (written < bytes.byteLength) {
        written += writeSync(
          fd,
          bytes,
          written,
          bytes.byteLength - written,
          index * CHUNK_BYTES + written,
        );
      }
    } finally {
      closeSync(fd);
    }
    // Read again: another piece of the same file may have been saved meanwhile.
    const now = this.meta(session, id) ?? m;
    if (!now.have.includes(index)) now.have = [...now.have, index].sort((a, b) => a - b);
    this.saveMeta(session, id, now);
    return { ok: true };
  }

  finish(token: string, id: string): Arrived | Fail {
    const session = sessionForToken(this.dataDir, token);
    if (!session) return fail("This upload link is not active.", 404);
    const m = this.meta(session, id);
    if (!m) return fail("That upload isn't open. Pick the file again.", 404);
    if (m.done) {
      return {
        sessionKey: session,
        path: m.done,
        name: basename(m.done),
        bytes: m.size,
        type: m.type,
        fresh: false,
      };
    }
    if (m.have.length !== m.chunks) {
      return fail(`${m.chunks - m.have.length} pieces are still missing.`, 409);
    }
    const part = join(this.partialDir(session), `${id}.part`);
    if (statSync(part).size !== m.size)
      return fail("The file came out the wrong size. Send it again.", 409);
    const folder = this.folderFor(session);
    const wanted = `${easternDate()}_${shelfName(m.name)}`;
    let dest = join(folder, wanted);
    for (let i = 2; existsSync(dest); i++) {
      dest = join(folder, `${basename(wanted, extname(wanted))}-${i}${extname(wanted)}`);
    }
    renameSync(part, dest);
    this.saveMeta(session, id, { ...m, done: dest });
    return {
      sessionKey: session,
      path: dest,
      name: basename(dest),
      bytes: m.size,
      type: m.type,
      fresh: true,
    };
  }

  /** Drop pieces nobody came back for, and the records of finished files. */
  sweep(sessionKeys: string[], olderThanMs: number, now = Date.now()): number {
    let removed = 0;
    for (const session of sessionKeys) {
      const dir = this.partialDir(session);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        const id = f.slice(0, -5);
        const m = this.meta(session, id);
        if (m && now - m.startedMs < olderThanMs) continue;
        for (const p of [join(dir, `${id}.part`), join(dir, f)]) {
          try {
            unlinkSync(p);
          } catch {}
        }
        removed++;
      }
    }
    return removed;
  }

  private partialDir(session: string): string {
    return join(this.folderFor(session), PARTIAL);
  }

  private meta(session: string, id: string): Meta | null {
    if (!/^[a-f0-9]{24}$/.test(id)) return null;
    try {
      return JSON.parse(readFileSync(join(this.partialDir(session), `${id}.json`), "utf8")) as Meta;
    } catch {
      return null;
    }
  }

  private saveMeta(session: string, id: string, m: Meta): void {
    atomicWriteFileSync(join(this.partialDir(session), `${id}.json`), JSON.stringify(m));
  }
}

function diskFree(dir: string): number {
  let probe = dir;
  while (!existsSync(probe) && probe !== "/") probe = join(probe, "..");
  try {
    const s = statfsSync(probe);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Every chat that has been given a link. */
export function knownSessions(dataDir: string): string[] {
  return Object.keys(readTokens(dataDir));
}

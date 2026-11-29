/**
 * The search cache as one file, so a process that needs it reads that file
 * instead of walking the index.
 *
 * The cache is every row's vector and the few fields a search filters on.
 * Loading it from the index means visiting every row of a table whose rows
 * are mostly text: measured 2026-11-26 on the live index (3.0 GB, 456,558
 * rows) that took 23.6 s for 0.7 GB of vectors, with the disk as the limit.
 * A daemon paid it at every start, and a session's own search tool paid it
 * again each time its copy had gone idle: 7 of its 8 calls in three days took
 * over 5 s, 24 s on average.
 *
 * Nothing trusts this file. Whoever loads it holds each row against the
 * index (`VectorStore`), by ref and rowid read from the primary key's index
 * alone, and fetches whatever differs. A file that is missing, cut short,
 * altered or old is the same as no file: the load goes to the index.
 *
 * Layout, little-endian: a header, the vectors as `count` rows of `dim`
 * floats, then the fields. Each of the two blocks has its SHA-256 in the
 * header, because the file is written without waiting for the disk and a
 * crash could leave the right length holding the wrong bytes.
 */
import { closeSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Where the daemon keeps the snapshot of its search cache. */
export function recallSnapshotPath(dataDir: string): string {
  return resolve(dataDir, "recall", "vectors.snapshot");
}

export type SnapshotRow = {
  ref: string;
  kind: string;
  chatGuid: string | null;
  sender: string | null;
  ts: number;
  /** The row's rowid in the index when it was read: a rewrite gives a row a new one. */
  rowid: number;
  vec: Float32Array;
  dim: number;
};

export type Snapshot = {
  rows: SnapshotRow[];
  /** Every index row at or below this rowid was in the cache when it was written. */
  maxRowid: number;
  createdAtMs: number;
  dim: number;
};

const MAGIC = 0x53564845; // "EHVS"
const VERSION = 1;
const HEADER_BYTES = 112;
const DIGEST_BYTES = 32;
const VECTOR_DIGEST_AT = 40;
const FIELD_DIGEST_AT = 72;
/** Rows a slice, on both sides: one write, or one read, between pauses. */
const SLICE_ROWS = 2_048;
const NONE = 0xffff;
const EMPTY_VECTOR = new Float32Array(0);

const pauseForOthers = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Write a snapshot beside `path` and move it into place. Rows of another
 * width than `dim`, or with a field too long for the format, are left out:
 * the loader fetches them from the index like any row the file lacks.
 */
export async function writeVectorSnapshot(
  path: string,
  rows: readonly SnapshotRow[],
  info: { dim: number; maxRowid: number; createdAtMs?: number },
  pause: () => Promise<void> = pauseForOthers,
): Promise<{ rows: number; bytes: number }> {
  const encoder = new TextEncoder();
  const { dim } = info;
  const kept = rows.filter((r) => r.dim === dim && r.vec.length === dim);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  let written = 0;
  let count = 0;
  try {
    writeSync(fd, new Uint8Array(HEADER_BYTES));
    written += HEADER_BYTES;

    // The fields are encoded first, since a row whose strings do not fit is
    // dropped and the vectors must be the same rows in the same order.
    const kinds: string[] = [];
    const kindIndex = new Map<string, number>();
    const fieldParts: Uint8Array[] = [];
    const included: SnapshotRow[] = [];
    for (let at = 0; at < kept.length; at += SLICE_ROWS) {
      const slice = kept.slice(at, at + SLICE_ROWS);
      const encoded = slice.map((r) => ({
        r,
        ref: encoder.encode(r.ref),
        chat: r.chatGuid === null ? null : encoder.encode(r.chatGuid),
        sender: r.sender === null ? null : encoder.encode(r.sender),
      }));
      const fits = encoded.filter(
        (e) =>
          e.ref.length < NONE &&
          (e.chat?.length ?? 0) < NONE &&
          (e.sender?.length ?? 0) < NONE &&
          (kindIndex.has(e.r.kind) || kinds.length < 255),
      );
      let bytes = 0;
      for (const e of fits) {
        bytes += 23 + e.ref.length + (e.chat?.length ?? 0) + (e.sender?.length ?? 0);
      }
      const part = new Uint8Array(bytes);
      const view = new DataView(part.buffer);
      let o = 0;
      for (const e of fits) {
        let kind = kindIndex.get(e.r.kind);
        if (kind === undefined) {
          kind = kinds.push(e.r.kind) - 1;
          kindIndex.set(e.r.kind, kind);
        }
        view.setFloat64(o, e.r.rowid, true);
        view.setFloat64(o + 8, e.r.ts, true);
        view.setUint8(o + 16, kind);
        view.setUint16(o + 17, e.ref.length, true);
        view.setUint16(o + 19, e.chat ? e.chat.length : NONE, true);
        view.setUint16(o + 21, e.sender ? e.sender.length : NONE, true);
        o += 23;
        part.set(e.ref, o);
        o += e.ref.length;
        if (e.chat) {
          part.set(e.chat, o);
          o += e.chat.length;
        }
        if (e.sender) {
          part.set(e.sender, o);
          o += e.sender.length;
        }
        included.push(e.r);
      }
      fieldParts.push(part);
      await pause();
    }
    count = included.length;

    const vectorHash = new Bun.CryptoHasher("sha256");
    for (let at = 0; at < included.length; at += SLICE_ROWS) {
      const slice = included.slice(at, at + SLICE_ROWS);
      const floats = new Float32Array(slice.length * dim);
      for (let i = 0; i < slice.length; i++) floats.set(slice[i]!.vec, i * dim);
      const bytes = new Uint8Array(floats.buffer);
      vectorHash.update(bytes);
      writeSync(fd, bytes);
      written += bytes.length;
      await pause();
    }

    const fieldHash = new Bun.CryptoHasher("sha256");
    const kindTable = encoder.encode(JSON.stringify(kinds));
    const preamble = new Uint8Array(4 + kindTable.length);
    new DataView(preamble.buffer).setUint32(0, kindTable.length, true);
    preamble.set(kindTable, 4);
    let fieldBytes = 0;
    for (const part of [preamble, ...fieldParts]) {
      fieldHash.update(part);
      writeSync(fd, part);
      fieldBytes += part.length;
      await pause();
    }
    written += fieldBytes;

    const header = new Uint8Array(HEADER_BYTES);
    const view = new DataView(header.buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, VERSION, true);
    view.setUint32(8, dim, true);
    view.setUint32(12, count, true);
    view.setFloat64(16, info.maxRowid, true);
    view.setFloat64(24, info.createdAtMs ?? Date.now(), true);
    view.setFloat64(32, fieldBytes, true);
    header.set(vectorHash.digest().subarray(0, DIGEST_BYTES), VECTOR_DIGEST_AT);
    header.set(fieldHash.digest().subarray(0, DIGEST_BYTES), FIELD_DIGEST_AT);
    writeSync(fd, header, 0, HEADER_BYTES, 0);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  return { rows: count, bytes: written };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Read a snapshot, or say why there is none to use. Reads a slice at a time,
 * so the thread that asked is never held for longer than one slice.
 */
export async function readVectorSnapshot(
  path: string,
  opts: { maxAgeMs?: number; nowMs?: number } = {},
): Promise<({ ok: true } & Snapshot) | { ok: false; reason: string }> {
  const file = Bun.file(path);
  if (!(await file.exists())) return { ok: false, reason: "no snapshot" };
  const size = file.size;
  if (size < HEADER_BYTES) return { ok: false, reason: "shorter than its header" };
  const header = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  const view = new DataView(header.buffer);
  if (view.getUint32(0, true) !== MAGIC) return { ok: false, reason: "not a snapshot" };
  if (view.getUint32(4, true) !== VERSION) return { ok: false, reason: "another format version" };
  const dim = view.getUint32(8, true);
  const count = view.getUint32(12, true);
  const maxRowid = view.getFloat64(16, true);
  const createdAtMs = view.getFloat64(24, true);
  const fieldBytes = view.getFloat64(32, true);
  const stride = dim * 4;
  const fieldsAt = HEADER_BYTES + count * stride;
  if (dim === 0 || size !== fieldsAt + fieldBytes) return { ok: false, reason: "cut short" };
  if (opts.maxAgeMs !== undefined && (opts.nowMs ?? Date.now()) - createdAtMs > opts.maxAgeMs) {
    return { ok: false, reason: "too old" };
  }

  const fields = new Uint8Array(await file.slice(fieldsAt, size).arrayBuffer());
  const fieldDigest = new Bun.CryptoHasher("sha256")
    .update(fields)
    .digest()
    .subarray(0, DIGEST_BYTES);
  if (!sameBytes(fieldDigest, header.subarray(FIELD_DIGEST_AT, FIELD_DIGEST_AT + DIGEST_BYTES))) {
    return { ok: false, reason: "its fields do not match their checksum" };
  }
  const rows: SnapshotRow[] = new Array(count);
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const fieldView = new DataView(fields.buffer, fields.byteOffset, fields.byteLength);
    const kindBytes = fieldView.getUint32(0, true);
    const kinds = JSON.parse(decoder.decode(fields.subarray(4, 4 + kindBytes))) as string[];
    let o = 4 + kindBytes;
    for (let i = 0; i < count; i++) {
      const rowid = fieldView.getFloat64(o, true);
      const ts = fieldView.getFloat64(o + 8, true);
      const kind = kinds[fieldView.getUint8(o + 16)];
      const refLen = fieldView.getUint16(o + 17, true);
      const chatLen = fieldView.getUint16(o + 19, true);
      const senderLen = fieldView.getUint16(o + 21, true);
      o += 23;
      if (kind === undefined) return { ok: false, reason: "a row of an unknown kind" };
      const ref = decoder.decode(fields.subarray(o, o + refLen));
      o += refLen;
      let chatGuid: string | null = null;
      if (chatLen !== NONE) {
        chatGuid = decoder.decode(fields.subarray(o, o + chatLen));
        o += chatLen;
      }
      let sender: string | null = null;
      if (senderLen !== NONE) {
        sender = decoder.decode(fields.subarray(o, o + senderLen));
        o += senderLen;
      }
      // The vector is filled in below, once its slice has been read.
      rows[i] = { ref, kind, chatGuid, sender, ts, rowid, dim, vec: EMPTY_VECTOR };
      if (i % (SLICE_ROWS * 8) === SLICE_ROWS * 8 - 1) await pauseForOthers();
    }
    if (o !== fields.length) return { ok: false, reason: "its fields do not end where they say" };
  } catch (err) {
    return { ok: false, reason: `unreadable fields: ${(err as Error).message}` };
  }

  const vectorHash = new Bun.CryptoHasher("sha256");
  for (let at = 0; at < count; at += SLICE_ROWS) {
    const n = Math.min(SLICE_ROWS, count - at);
    const from = HEADER_BYTES + at * stride;
    const bytes = new Uint8Array(await file.slice(from, from + n * stride).arrayBuffer());
    if (bytes.length !== n * stride) return { ok: false, reason: "cut short" };
    vectorHash.update(bytes);
    const floats = new Float32Array(bytes.buffer, bytes.byteOffset, n * dim);
    for (let i = 0; i < n; i++) {
      // A copy of its own, so that replacing a row frees its vector instead
      // of leaving the whole slice held by its neighbours.
      rows[at + i]!.vec = floats.slice(i * dim, (i + 1) * dim);
    }
  }
  const vectorDigest = vectorHash.digest().subarray(0, DIGEST_BYTES);
  if (
    !sameBytes(vectorDigest, header.subarray(VECTOR_DIGEST_AT, VECTOR_DIGEST_AT + DIGEST_BYTES))
  ) {
    return { ok: false, reason: "its vectors do not match their checksum" };
  }
  return { ok: true, rows, maxRowid, createdAtMs, dim };
}

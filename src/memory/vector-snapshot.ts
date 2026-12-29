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
 * bytes (`VectorTable`'s own form), then the names the fields refer to and
 * the fields. Each of the two blocks has its SHA-256 in the header, because
 * the file is written without waiting for the disk and a crash could leave
 * the right length holding the wrong bytes.
 */
import { closeSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { VectorTable } from "./vector-table.ts";

/** Where the daemon keeps the snapshot of its search cache. */
export function recallSnapshotPath(dataDir: string): string {
  return resolve(dataDir, "recall", "vectors.snapshot");
}

export type Snapshot = {
  /** Its rows in slots 0 to `table.end`, none of them empty. */
  table: VectorTable;
  /** Every index row at or below this rowid was in the cache when it was written. */
  maxRowid: number;
  createdAtMs: number;
};

const MAGIC = 0x53564845; // "EHVS"
/** 2: vectors as bytes with a scale, names once. 1 held 32-bit floats. */
const VERSION = 2;
const HEADER_BYTES = 112;
const DIGEST_BYTES = 32;
const VECTOR_DIGEST_AT = 40;
const FIELD_DIGEST_AT = 72;
/** What a row's fields take before its ref. */
const FIELD_BYTES = 34;
/** Rows a slice, on both sides: one write, or one read, between pauses. */
const SLICE_ROWS = 8_192;
const LONGEST_REF = 0xffff;

const pauseForOthers = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Write a snapshot beside `path` and move it into place. The table may change
 * between slices: a row is read whole, vector and fields, in the slice its
 * slot falls in, and one that moved or came later is the loader's to fetch.
 * A ref too long for the format is left out the same way.
 */
export async function writeVectorSnapshot(
  path: string,
  table: VectorTable,
  info: { maxRowid: number; createdAtMs?: number },
  pause: () => Promise<void> = pauseForOthers,
): Promise<{ rows: number; bytes: number }> {
  const encoder = new TextEncoder();
  const { dim } = table;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  let count = 0;
  let written = HEADER_BYTES;
  try {
    writeSync(fd, new Uint8Array(HEADER_BYTES));
    const vectorHash = new Bun.CryptoHasher("sha256");
    const fieldParts: Uint8Array[] = [];
    for (let from = 0; from < table.end; from += SLICE_ROWS) {
      const rows: { slot: number; ref: Uint8Array }[] = [];
      let bytes = 0;
      for (let slot = from; slot < Math.min(from + SLICE_ROWS, table.end); slot++) {
        const ref = table.refAt(slot);
        if (ref === null) continue;
        const encoded = encoder.encode(ref);
        if (encoded.length > LONGEST_REF) continue;
        rows.push({ slot, ref: encoded });
        bytes += FIELD_BYTES + encoded.length;
      }
      const vectors = new Uint8Array(rows.length * dim);
      const part = new Uint8Array(bytes);
      const view = new DataView(part.buffer);
      let o = 0;
      for (const [i, { slot, ref }] of rows.entries()) {
        const { codes, scale } = table.coded(slot);
        vectors.set(new Uint8Array(codes.buffer, codes.byteOffset, dim), i * dim);
        view.setFloat64(o, table.rowid(slot), true);
        view.setFloat64(o + 8, table.ts(slot), true);
        view.setFloat32(o + 16, scale, true);
        view.setUint32(o + 20, table.kindId(slot), true);
        view.setUint32(o + 24, table.chatId(slot), true);
        view.setUint32(o + 28, table.senderId(slot), true);
        view.setUint16(o + 32, ref.length, true);
        part.set(ref, o + FIELD_BYTES);
        o += FIELD_BYTES + ref.length;
      }
      vectorHash.update(vectors);
      writeSync(fd, vectors);
      written += vectors.length;
      fieldParts.push(part);
      count += rows.length;
      await pause();
    }

    // Last, so that every name a row above refers to is in them.
    const names = encoder.encode(
      JSON.stringify([table.kinds.list, table.chats.list, table.senders.list]),
    );
    const preamble = new Uint8Array(4 + names.length);
    new DataView(preamble.buffer).setUint32(0, names.length, true);
    preamble.set(names, 4);
    const fieldHash = new Bun.CryptoHasher("sha256");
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
  return a.length === b.length && a.every((x, i) => x === b[i]);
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
  const fieldsAt = HEADER_BYTES + count * dim;
  if (dim === 0 || size !== fieldsAt + fieldBytes) return { ok: false, reason: "cut short" };
  if (opts.maxAgeMs !== undefined && (opts.nowMs ?? Date.now()) - createdAtMs > opts.maxAgeMs) {
    return { ok: false, reason: "too old" };
  }

  const fields = new Uint8Array(await file.slice(fieldsAt, size).arrayBuffer());
  const fieldDigest = new Bun.CryptoHasher("sha256").update(fields).digest();
  if (!sameBytes(fieldDigest, header.subarray(FIELD_DIGEST_AT, FIELD_DIGEST_AT + DIGEST_BYTES))) {
    return { ok: false, reason: "its fields do not match their checksum" };
  }

  const table = new VectorTable(dim);
  const vectorHash = new Bun.CryptoHasher("sha256");
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const fieldView = new DataView(fields.buffer, fields.byteOffset, fields.byteLength);
    const nameBytes = fieldView.getUint32(0, true);
    const [kinds, chats, senders] = JSON.parse(
      decoder.decode(fields.subarray(4, 4 + nameBytes)),
    ) as (string | null)[][];
    let o = 4 + nameBytes;
    for (let from = 0; from < count; from += SLICE_ROWS) {
      const n = Math.min(SLICE_ROWS, count - from);
      const at = HEADER_BYTES + from * dim;
      const bytes = new Uint8Array(await file.slice(at, at + n * dim).arrayBuffer());
      if (bytes.length !== n * dim) return { ok: false, reason: "cut short" };
      vectorHash.update(bytes);
      const codes = new Int8Array(bytes.buffer, bytes.byteOffset, n * dim);
      for (let i = 0; i < n; i++) {
        const kind = kinds![fieldView.getUint32(o + 20, true)];
        const chatGuid = chats![fieldView.getUint32(o + 24, true)];
        const sender = senders![fieldView.getUint32(o + 28, true)];
        if (!kind || chatGuid === undefined || sender === undefined) {
          return { ok: false, reason: "a row names something it does not list" };
        }
        const refAt = o + FIELD_BYTES;
        const refEnd = refAt + fieldView.getUint16(o + 32, true);
        table.setCoded(
          {
            ref: decoder.decode(fields.subarray(refAt, refEnd)),
            kind,
            chatGuid,
            sender,
            rowid: fieldView.getFloat64(o, true),
            ts: fieldView.getFloat64(o + 8, true),
          },
          codes.subarray(i * dim, (i + 1) * dim),
          fieldView.getFloat32(o + 16, true),
        );
        o = refEnd;
      }
    }
    if (o !== fields.length) return { ok: false, reason: "its fields do not end where they say" };
  } catch (err) {
    return { ok: false, reason: `unreadable fields: ${(err as Error).message}` };
  }
  const vectorDigest = vectorHash.digest();
  if (
    !sameBytes(vectorDigest, header.subarray(VECTOR_DIGEST_AT, VECTOR_DIGEST_AT + DIGEST_BYTES))
  ) {
    return { ok: false, reason: "its vectors do not match their checksum" };
  }
  return { ok: true, table, maxRowid, createdAtMs };
}

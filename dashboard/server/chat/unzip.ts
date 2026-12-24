import { inflateRawSync } from "node:zlib";

/** The files inside a zip, one at a time and none larger than allowed: a small zip can hold gigabytes. */

const END = 0x06054b50;
const ENTRY = 0x02014b50;
/** The end record is the last thing in the file but for a comment of at most 64 KB. */
const END_SEARCH = 65_557;

export type Zip = { read: (name: string) => string | null };

export function openZip(bytes: Buffer, maxEntryBytes: number): Zip | null {
  const end = bytes.lastIndexOf(Buffer.from("PK\x05\x06"));
  if (end < 0 || end < bytes.length - END_SEARCH || end + 22 > bytes.length) return null;
  if (bytes.readUInt32LE(end) !== END) return null;
  const entries = new Map<string, { method: number; packed: number; at: number }>();
  let at = bytes.readUInt32LE(end + 16);
  for (let left = bytes.readUInt16LE(end + 10); left > 0; left--) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== ENTRY) return null;
    const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
    entries.set(bytes.toString("utf8", at + 46, nameEnd), {
      method: bytes.readUInt16LE(at + 10),
      packed: bytes.readUInt32LE(at + 20),
      at: bytes.readUInt32LE(at + 42),
    });
    at = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return {
    read: (name) => {
      const e = entries.get(name);
      if (!e || e.at + 30 > bytes.length) return null;
      const from = e.at + 30 + bytes.readUInt16LE(e.at + 26) + bytes.readUInt16LE(e.at + 28);
      const data = bytes.subarray(from, from + e.packed);
      if (e.method === 0) return data.length > maxEntryBytes ? null : data.toString("utf8");
      try {
        return inflateRawSync(data, { maxOutputLength: maxEntryBytes }).toString("utf8");
      } catch {
        return null;
      }
    },
  };
}

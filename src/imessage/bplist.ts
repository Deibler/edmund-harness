/**
 * A reader for Apple's binary property list format (`bplist00`), enough for
 * the small dictionaries chat.db keeps in `attachment.user_info`.
 *
 * It replaces a `plutil` child process run on the daemon's thread for every
 * voice note the watcher and the indexer saw (247 runs in three days, up to
 * 47 ms each). The format: an 8-byte header, objects, a table of each
 * object's offset, and a 32-byte trailer that says how wide the offsets and
 * object references are, how many objects there are, which one is the top,
 * and where the offset table starts.
 *
 * Anything malformed throws; callers treat that as "no value", as they
 * treated a failed `plutil`.
 */

export type PlistValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Date
  | Uint8Array
  | { uid: number }
  | PlistValue[]
  | { [key: string]: PlistValue };

/** Seconds between 1970-01-01 and Apple's epoch, 2001-01-01. */
const APPLE_EPOCH_S = 978_307_200;
/** A user_info blob is a few hundred bytes; refuse to walk anything absurd. */
const MAX_OBJECTS = 1_000_000;
const MAX_DEPTH = 64;

export function readBinaryPlist(bytes: Uint8Array): PlistValue {
  if (bytes.length < 40) throw new Error("bplist: too short");
  if (latin1(bytes, 0, 8) !== "bplist00") throw new Error("bplist: not a binary plist");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const t = bytes.length - 32;
  const offsetSize = view.getUint8(t + 6);
  const refSize = view.getUint8(t + 7);
  const count = uintAt(view, t + 8, 8);
  const top = uintAt(view, t + 16, 8);
  const tableAt = uintAt(view, t + 24, 8);
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8) {
    throw new Error("bplist: bad trailer");
  }
  if (count > MAX_OBJECTS || top >= count || tableAt + count * offsetSize > t) {
    throw new Error("bplist: bad trailer");
  }

  const offsetOf = (ref: number): number => {
    if (ref >= count) throw new Error("bplist: reference out of range");
    const at = uintAt(view, tableAt + ref * offsetSize, offsetSize);
    if (at < 8 || at >= tableAt) throw new Error("bplist: offset out of range");
    return at;
  };

  const lengthAt = (info: number, at: number): { length: number; start: number } => {
    if (info !== 0xf) return { length: info, start: at + 1 };
    const marker = view.getUint8(at + 1);
    if (marker >> 4 !== 0x1) throw new Error("bplist: bad length");
    const width = 1 << (marker & 0xf);
    return { length: uintAt(view, at + 2, width), start: at + 2 + width };
  };

  const read = (ref: number, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new Error("bplist: nested too deep");
    const at = offsetOf(ref);
    const marker = view.getUint8(at);
    const kind = marker >> 4;
    const info = marker & 0xf;
    switch (kind) {
      case 0x0:
        if (info === 0x0) return null;
        if (info === 0x8) return false;
        if (info === 0x9) return true;
        throw new Error("bplist: unknown simple value");
      case 0x1: {
        const width = 1 << info;
        if (width === 16) return view.getBigInt64(at + 9);
        if (width === 8) {
          const value = view.getBigInt64(at + 1);
          const n = Number(value);
          return Number.isSafeInteger(n) ? n : value;
        }
        return uintAt(view, at + 1, width);
      }
      case 0x2:
        if (info === 2) return view.getFloat32(at + 1);
        if (info === 3) return view.getFloat64(at + 1);
        throw new Error("bplist: bad real");
      case 0x3:
        return new Date((view.getFloat64(at + 1) + APPLE_EPOCH_S) * 1000);
      case 0x4: {
        const { length, start } = lengthAt(info, at);
        if (start + length > bytes.length) throw new Error("bplist: read past the end");
        return bytes.slice(start, start + length);
      }
      case 0x5: {
        const { length, start } = lengthAt(info, at);
        if (start + length > bytes.length) throw new Error("bplist: read past the end");
        return latin1(bytes, start, start + length);
      }
      case 0x6: {
        const { length, start } = lengthAt(info, at);
        let out = "";
        for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint16(start + i * 2));
        return out;
      }
      case 0x8:
        return { uid: uintAt(view, at + 1, info + 1) };
      case 0xa:
      case 0xc: {
        const { length, start } = lengthAt(info, at);
        const out: PlistValue[] = [];
        for (let i = 0; i < length; i++) {
          out.push(read(uintAt(view, start + i * refSize, refSize), depth + 1));
        }
        return out;
      }
      case 0xd: {
        const { length, start } = lengthAt(info, at);
        const out: { [key: string]: PlistValue } = {};
        for (let i = 0; i < length; i++) {
          const key = read(uintAt(view, start + i * refSize, refSize), depth + 1);
          if (typeof key !== "string") throw new Error("bplist: key is not a string");
          const valueRef = uintAt(view, start + (length + i) * refSize, refSize);
          Object.defineProperty(out, key, {
            value: read(valueRef, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      }
      default:
        throw new Error(`bplist: unknown object type 0x${kind.toString(16)}`);
    }
  };

  return read(top, 0);
}

/** One character per byte: plist ASCII strings, and the header. */
function latin1(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

function uintAt(view: DataView, at: number, width: number): number {
  if (at + width > view.byteLength) throw new Error("bplist: read past the end");
  let n = 0;
  for (let i = 0; i < width; i++) n = n * 256 + view.getUint8(at + i);
  if (!Number.isSafeInteger(n)) throw new Error("bplist: number too large");
  return n;
}

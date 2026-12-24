import { deflateSync } from "node:zlib";

function chunk(type: string, body: Uint8Array): Buffer {
  const named = Buffer.concat([Buffer.from(type), body]);
  const out = Buffer.alloc(8);
  out.writeUInt32BE(body.length, 0);
  out.writeUInt32BE(Bun.hash.crc32(named), 4);
  return Buffer.concat([out.subarray(0, 4), named, out.subarray(4)]);
}

/**
 * A black PNG of any size, a few KB however large it says it is. `ballast` is
 * bytes that do nothing, for a file heavy enough to be worth making lighter.
 */
export function blankPng(
  width: number,
  height: number,
  opts: { bits?: number; ballast?: number } = {},
) {
  const { bits = 1, ballast = 0 } = opts;
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = bits;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", head),
    chunk("tEXt", Buffer.concat([Buffer.from("k\0"), Buffer.alloc(ballast, 65)])),
    chunk("IDAT", deflateSync(Buffer.alloc((Math.ceil((width * bits) / 8) + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * A photo the size a phone takes, through the shut-in `sips`. One that lacked a
 * permission wrote a grey picture and said it went well, and a small photo came
 * out right either way (2026-12-23), so this one is large and its pixels are
 * looked at.
 */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runShutIn } from "../src/media/picture-guard.ts";
import { runCommand } from "../src/util/run-command.ts";

const SIPS = "/usr/bin/sips";
const dir = mkdtempSync(join(tmpdir(), "phone-photo-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const at = (name: string) => join(dir, name);

/** Colour that runs across and down, as an uncompressed picture. */
function drawn(width: number, height: number): Buffer {
  const file = Buffer.alloc(54 + width * height * 3);
  file.write("BM");
  file.writeUInt32LE(file.length, 2);
  file.writeUInt32LE(54, 10);
  file.writeUInt32LE(40, 14);
  file.writeInt32LE(width, 18);
  file.writeInt32LE(height, 22);
  file.writeUInt16LE(1, 26);
  file.writeUInt16LE(24, 28);
  for (let y = 0, i = 54; y < height; y++) {
    for (let x = 0; x < width; x++) {
      file[i++] = (x * 255) / width;
      file[i++] = (y * 255) / height;
      file[i++] = 255 - (x * 255) / width;
    }
  }
  return file;
}

/** The pixels of a picture made very small, by an ordinary `sips`. */
async function pixels(path: string): Promise<Buffer> {
  const small = `${path}.small.bmp`;
  await runCommand([SIPS, "-z", "24", "32", "-s", "format", "bmp", path, "--out", small]);
  const file = readFileSync(small);
  return file.subarray(file.readUInt32LE(10));
}
const apart = (a: Buffer, b: Buffer) =>
  a.reduce((sum, value, i) => sum + Math.abs(value - (b[i] ?? 0)), 0) / a.length;

writeFileSync(at("drawn.bmp"), drawn(4032, 3024));
await runCommand([SIPS, "-s", "format", "heic", at("drawn.bmp"), "--out", at("photo.heic")]);

// A machine that cannot make such a photo has nothing to try it with.
test.skipIf(!existsSync(at("photo.heic")))("a phone's photo keeps its picture", async () => {
  const from = at("photo.heic");
  const original = await pixels(from);
  for (const [name, size] of Object.entries({ whole: [], smaller: ["-Z", "2000"] })) {
    const to = at(`${name}.jpg`);
    const args = [...size, "-s", "format", "jpeg", from, "--out", to];
    const { code } = await runShutIn(SIPS, args, { from, to });
    expect(code).toBe(0);
    expect(apart(original, await pixels(to))).toBeLessThan(6);
  }
});

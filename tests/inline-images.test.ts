/**
 * Preparing a photo for the model runs `sips`, up to three times a photo:
 * read its size, convert it, shrink it. It ran synchronously on the daemon's
 * thread, up to 178 ms a call (2026-12-02 to 12-05), several times for a turn
 * with photos, and nothing else in the daemon moved meanwhile. It is async
 * now; the proof is a timer that keeps firing while a large photo is shrunk.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareInlineImages } from "../src/model/inline-images.ts";
import { runCommand } from "../src/util/run-command.ts";
import { blankPng } from "./helpers/pictures.ts";

const dir = mkdtempSync(join(tmpdir(), "inline-images-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A one-pixel PNG, which `sips` scales up into a photo-sized one. */
const PIXEL = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  ),
  (c) => c.charCodeAt(0),
);

async function photo(name: string, width: number, height: number, format = "png"): Promise<string> {
  const seed = join(dir, `${name}.seed.png`);
  writeFileSync(seed, PIXEL);
  const out = join(dir, `${name}.${format === "png" ? "png" : format}`);
  const made = await runCommand([
    "sips",
    "-z",
    String(height),
    String(width),
    "-s",
    "format",
    format,
    seed,
    "--out",
    out,
  ]);
  if (made.code !== 0) throw new Error(`sips could not make the fixture: ${made.stderr}`);
  return out;
}

describe("prepareInlineImages", () => {
  test("shrinks a photo over the cap, and the thread keeps running meanwhile", async () => {
    const big = await photo("big", 4000, 3000);
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 2);
    const [image] = await prepareInlineImages([big], dir);
    clearInterval(timer);
    expect(image?.mediaType).toBe("image/jpeg");
    expect(image?.preparedPath).toEndWith(".cap2000.jpg");
    const dims = await runCommand(["sips", "-g", "pixelWidth", image!.preparedPath]);
    expect(dims.stdout).toContain("pixelWidth: 2000");
    expect(ticks).toBeGreaterThan(0);
  });

  test("converts a format the model does not take, and leaves a small one as it is", async () => {
    const tiff = await photo("scan", 40, 30, "tiff");
    const small = await photo("small", 40, 30);
    const [converted, kept] = await prepareInlineImages([tiff, small], dir);
    expect(converted?.preparedPath).toEndWith(".inline.jpg");
    expect(converted?.mediaType).toBe("image/jpeg");
    expect(kept?.preparedPath).toBe(small);
    expect(kept?.mediaType).toBe("image/png");
  });

  test("leaves out one too large to unpack, whatever its name says, and keeps the others", async () => {
    // 72 million pixels in a file of 100 KB. The name used to be read for the size.
    const huge = join(dir, "x pixelWidth: 1 pixelHeight: 1 .png");
    writeFileSync(huge, blankPng(12_000, 6_000));
    const small = await photo("beside", 40, 30);
    const kept = await prepareInlineImages([huge, small], dir);
    expect(kept.map((i) => i.sourcePath)).toEqual([small]);
    expect(existsSync(join(dir, "x pixelWidth: 1 pixelHeight: 1 .png.cap2000.jpg"))).toBe(false);
  });

  test("skips a missing file", async () => {
    expect(await prepareInlineImages([join(dir, "nope.png")], dir)).toEqual([]);
  });
});

describe("runCommand", () => {
  test("passes input, and reports a command that cannot start or runs too long", async () => {
    expect((await runCommand(["cat"], { input: "hello" })).stdout).toBe("hello");
    // Bytes, as a view into a larger buffer: only the view's bytes are sent.
    const whole = Buffer.from("xxbytesxx");
    expect((await runCommand(["cat"], { input: whole.subarray(2, 7) })).stdout).toBe("bytes");
    const missing = await runCommand(["/nonexistent/command"]);
    expect(missing.code).toBeNull();
    const slow = await runCommand(["sleep", "5"], { timeoutMs: 50 });
    expect(slow.timedOut).toBe(true);
    expect(slow.code).toBeNull();
  });
});

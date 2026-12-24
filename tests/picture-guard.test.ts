/**
 * Files other people sent are opened by `sips` and `afconvert`, which go by
 * what is in a file. The programs run shut in, and a picture's own account of
 * itself is read before it is unpacked, whatever its name says.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSafeToUnpack, measurePicture, runShutIn } from "../src/media/picture-guard.ts";
import { runCommand } from "../src/util/run-command.ts";
import { blankPng } from "./helpers/pictures.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "picture-guard-"));
  writeFileSync(join(dir, "a.png"), blankPng(600, 400));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, content: string | Uint8Array) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};
const isSafe = async (path: string) => {
  const picture = await measurePicture(path);
  return picture !== null && isSafeToUnpack(path, picture);
};

describe("what people send", () => {
  /** Made here from a PNG, but for the two that this Mac may have no encoder for. */
  const sample = async (ext: string) => {
    const to = join(dir, `sample.${ext}`);
    if (ext === "heic" || ext === "webp") copyFileSync(join(FIXTURES, `tiny.${ext}`), to);
    else {
      const format = ext === "jpg" ? "jpeg" : ext;
      await runCommand(["sips", "-s", "format", format, join(dir, "a.png"), "--out", to]);
    }
    return to;
  };

  for (const ext of ["jpg", "heic", "png", "gif", "webp", "pdf", "tiff", "bmp"]) {
    test(`a .${ext} is measured and drawn`, async () => {
      const from = await sample(ext);
      expect(await isSafe(from)).toBe(true);
      const to = join(dir, `${ext}-drawn.jpg`);
      const args = ["-Z", "10", "-s", "format", "jpeg", from, "--out", to];
      expect((await runShutIn("/usr/bin/sips", args, { from, to })).code).toBe(0);
      expect(await measurePicture(to)).toMatchObject({ width: 10, format: "jpeg" });
    });
  }

  test("a voice note is turned into one a browser plays", async () => {
    const [wav, from, to] = [join(dir, "v.wav"), join(dir, "v.caf"), join(dir, "v.m4a")];
    writeFileSync(wav, silence(8_000));
    await runCommand(["afconvert", "-f", "caff", "-d", "aac", wav, from]);
    const args = ["-f", "m4af", "-d", "aac", from, to];
    expect((await runShutIn("/usr/bin/afconvert", args, { from, to })).code).toBe(0);
    expect(statSync(to).size).toBeGreaterThan(0);
  });
});

/** A second of nothing, as a WAV. */
function silence(rate: number): Buffer {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + rate * 2, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(rate * 2, 40);
  return Buffer.concat([head, Buffer.alloc(rate * 2)]);
}

describe("a picture made to hurt", () => {
  test("is measured by what is in it, not by what its name says", async () => {
    const answers = ["pixelWidth: 1", "pixelHeight: 1", "format: png", "bitsPerSample: 8"];
    const names = [`${answers.join(" ")} .png`, `x\n  ${answers.join("\n  ")}\n.png`];
    for (const name of names) {
      const path = file(name, blankPng(12_000, 6_000));
      expect(await measurePicture(path)).toMatchObject({ width: 12_000, height: 6_000 });
      expect(await isSafe(path)).toBe(false);
    }
  });

  test("is counted by what it unpacks to: a phone's largest is fine, twice as deep is not", async () => {
    expect(await isSafe(file("panorama.png", blankPng(16_000, 3_900, { bits: 8 })))).toBe(true);
    expect(await isSafe(file("deep.png", blankPng(16_000, 3_900, { bits: 16 })))).toBe(false);
    const scan = { width: 4_000, height: 2_000, format: "tiff", bits: 32, samples: 4 };
    expect(isSafeToUnpack("a.tif", scan)).toBe(true);
    expect(isSafeToUnpack("a.tif", { ...scan, height: 4_000 })).toBe(false);
    expect(isSafeToUnpack("a.tif", { ...scan, bits: 8, samples: 100 })).toBe(false);
  });

  test("is not opened as something its name does not say", async () => {
    const tiff = join(dir, "scan.tiff");
    await runCommand(["sips", "-s", "format", "tiff", join(dir, "a.png"), "--out", tiff]);
    const renamed = join(dir, "holiday.jpg");
    copyFileSync(tiff, renamed);
    expect([await isSafe(tiff), await isSafe(renamed)]).toEqual([true, false]);
    // A download saved under the wrong everyday name is an ordinary thing.
    copyFileSync(join(dir, "a.png"), join(dir, "saved.jpg"));
    expect(await isSafe(join(dir, "saved.jpg"))).toBe(true);
    expect(await isSafe(file("words.png", "not a picture"))).toBe(false);
  });
});

describe("a program given such a file", () => {
  const from = () => file("in.txt", "in");

  test("reads that file and no other", async () => {
    const secret = file("secret.txt", "secret");
    const read = (path: string) => runShutIn("/usr/bin/head", [path], { from: from() });
    expect((await read(join(dir, "in.txt"))).stdout).toBe("in");
    expect(await read(secret)).toMatchObject({ code: 1, stdout: "" });
  });

  test("writes its result and nothing beside it", async () => {
    const to = join(dir, "out.txt");
    const touch = (path: string) => runShutIn("/usr/bin/touch", [path], { from: from(), to });
    expect([(await touch(to)).code, existsSync(to)]).toEqual([0, true]);
    const beside = join(dir, "beside.txt");
    expect([(await touch(beside)).code, existsSync(beside)]).toEqual([1, false]);
  });

  test("starts no other program, and sees nothing of this one's environment", async () => {
    const run = (args: string[]) => runShutIn("/usr/bin/env", args, { from: from() });
    expect((await run(["/usr/bin/true"])).code).not.toBe(0);
    expect((await run([])).stdout).not.toContain("HOME=");
  });

  test("reaches no network", async () => {
    let asked = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        asked++;
        return new Response("hello");
      },
    });
    const url = `http://127.0.0.1:${server.port}/`;
    try {
      expect((await runCommand(["/usr/bin/curl", "-s", url])).stdout).toBe("hello");
      const shut = await runShutIn("/usr/bin/curl", ["-s", url], { from: from() });
      expect([shut.code === 0, shut.stdout, asked]).toEqual([false, "", 1]);
    } finally {
      server.stop(true);
    }
  });
});

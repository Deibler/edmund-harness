/** Lighter copies of files, the line they are made in, and the room all of it may take. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileRoom, ROOM } from "../dashboard/server/chat/file-room.ts";
import { Previews } from "../dashboard/server/chat/previews.ts";
import { Turns } from "../dashboard/server/chat/turns.ts";
import { measurePicture } from "../src/media/picture-guard.ts";
import { runCommand } from "../src/util/run-command.ts";
import { eraseFiles, newFileSlot, previewFolder, tidyFiles } from "../src/webchat/files.ts";
import { blankPng } from "./helpers/pictures.ts";

const ROBIN = "imessage:dm:+15550100001";
const SAM = "imessage:dm:+15550100002";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edmund-previews-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string | Uint8Array) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};
/** Heavy enough to be worth making lighter. */
const photo = (name: string, side = 1_000) =>
  file(name, blankPng(side, side, { ballast: 300_000 }));

describe("a lighter copy", () => {
  test("is made once, and goes with the conversation when that is erased", async () => {
    const previews = new Previews(dir);
    const path = photo("a.png");
    const made = await previews.of(ROBIN, path, "small");
    expect(made).toStartWith(previewFolder(dir, ROBIN));
    const { mtimeMs } = statSync(made);
    expect(await previews.of(ROBIN, path, "small")).toBe(made);
    expect(statSync(made).mtimeMs).toBe(mtimeMs);
    const sams = await previews.of(SAM, path, "small");
    // A day later it is still there: it is not an upload that was never sent.
    tidyFiles(dir, ROBIN, new Set(), Date.now() + 48 * 3_600_000);
    expect(existsSync(made)).toBe(true);
    eraseFiles(dir, ROBIN);
    expect([existsSync(made), existsSync(sams)]).toEqual([false, true]);
  });

  test("is never larger than the picture", async () => {
    const small = await new Previews(dir).of(ROBIN, photo("b.png", 300), "large");
    expect(await measurePicture(small)).toMatchObject({ width: 300 });
    // Nothing in this one can be made smaller, so there is no use in a copy.
    const noise = file("noise.bmp", noiseBmp(400));
    const png = join(dir, "noise.png");
    await runCommand(["sips", "-s", "format", "png", noise, "--out", png]);
    expect(await new Previews(dir).of(ROBIN, png, "large")).toBe(png);
  });

  test("the ones from when they were all in one folder are removed, and nothing else is", () => {
    const old = join(dir, "webchat", "previews");
    mkdirSync(old, { recursive: true });
    const key = "0123456789".repeat(4);
    const names = [`${key}.jpg`, `${key}.part.png`, `${key}.m4a`, `${key}.txt`, "notes.jpg"];
    for (const name of names) writeFileSync(join(old, name), "x");
    new Previews(dir);
    expect(readdirSync(old).sort()).toEqual([`${key}.txt`, "notes.jpg"]);
    for (const name of readdirSync(old)) rmSync(join(old, name));
    new Previews(dir);
    expect(existsSync(old)).toBe(false);
  });
});

/** Random colours: a picture no format makes smaller. */
function noiseBmp(side: number): Buffer {
  const head = Buffer.alloc(54);
  head.write("BM");
  head.writeUInt32LE(54 + side * side * 3, 2);
  head.writeUInt32LE(54, 10);
  head.writeUInt32LE(40, 14);
  head.writeInt32LE(side, 18);
  head.writeInt32LE(side, 22);
  head.writeUInt16LE(1, 26);
  head.writeUInt16LE(24, 28);
  return Buffer.concat([head, randomBytes(side * side * 3)]);
}

describe("the line", () => {
  /** Work that goes on until it is let go. */
  const held = () => {
    const started: string[] = [];
    const letGo = new Map<string, (made: string | null) => void>();
    const work = (name: string) => () => {
      started.push(name);
      return new Promise<string | null>((done) => letGo.set(name, done));
    };
    return { started, work, end: (n: string, made: string | null = n) => letGo.get(n)!(made) };
  };
  const settle = () => Bun.sleep(1);

  test("one conversation's slow files hold up nobody else's", async () => {
    const turns = new Turns(2);
    const { started, work, end } = held();
    for (const n of ["slow1", "slow2", "slow3"]) void turns.run(ROBIN, n, work(n));
    void turns.run(SAM, "photo", work("photo"));
    await settle();
    expect(started).toEqual(["slow1", "photo"]);
    end("slow1");
    await settle();
    expect(started).toEqual(["slow1", "photo", "slow2"]);
  });

  test("with one place left, the conversations take it in turn", async () => {
    const turns = new Turns(1);
    const { started, work, end } = held();
    for (const n of ["r1", "r2", "r3"]) void turns.run(ROBIN, n, work(n));
    void turns.run(SAM, "s1", work("s1"));
    for (const n of ["r1", "r2", "s1", "r3"]) {
      await settle();
      expect(started.at(-1)).toBe(n);
      end(n);
    }
  });

  test("has an end, past which the file itself is shown", async () => {
    const turns = new Turns(1);
    const { work } = held();
    for (let i = 0; i < 61; i++) void turns.run(ROBIN, `${i}`, work(`${i}`));
    expect(await turns.run(ROBIN, "one more", work("one more"))).toBeNull();
    // Somebody else's waits its turn, and is not turned away.
    const sams = turns.run(SAM, "s", work("s")).then(() => "answered");
    expect(await Promise.race([sams, settle().then(() => "waiting")])).toBe("waiting");
  });

  test("what failed is not tried again, and the same thing asked twice is done once", async () => {
    const turns = new Turns(2);
    let tries = 0;
    const work = async () => {
      tries++;
      await settle();
      return null;
    };
    await Promise.all([turns.run(ROBIN, "bad", work), turns.run(ROBIN, "bad", work)]);
    expect(await turns.run(ROBIN, "bad", work)).toBeNull();
    expect(tries).toBe(1);
  });
});

describe("the room", () => {
  const MB = 1024 ** 2;
  const LITTLE = { conversation: 10 * MB, files: 4, everyone: 15 * MB, leftFree: 0 };
  const keep = (who: string, bytes: number) => {
    const path = newFileSlot(dir, who, "f");
    writeFileSync(path, "");
    truncateSync(path, bytes);
  };

  test("is put aside when a file starts, so many at once cannot share the last of it", () => {
    keep(ROBIN, 4 * MB);
    const room = new FileRoom(dir, LITTLE);
    const first = room.take(ROBIN, 5 * MB);
    expect(first).not.toBeNull();
    expect(room.take(ROBIN, 2 * MB)).toBeNull();
    first!(1 * MB); // It came to less than was put aside.
    expect(room.take(ROBIN, 2 * MB)).not.toBeNull();
  });

  test("has an end for one conversation's files, and for everybody's together", () => {
    for (let i = 0; i < 4; i++) keep(ROBIN, 1);
    keep(SAM, 9 * MB);
    const room = new FileRoom(dir, LITTLE);
    expect(room.take(ROBIN, 1)).toBeNull();
    expect(room.take("imessage:dm:+15550100003", 7 * MB)).toBeNull();
    expect(room.take("imessage:dm:+15550100003", 5 * MB)).not.toBeNull();
  });

  test("never takes the last of the disk", () => {
    expect(new FileRoom(dir, { ...LITTLE, leftFree: 1024 ** 5 }).take(ROBIN, 1)).toBeNull();
    expect(ROOM.leftFree).toBeGreaterThanOrEqual(5 * 1024 ** 3);
  });

  test("counts the lighter copies", async () => {
    const previews = new Previews(dir);
    const made = await previews.of(ROBIN, photo("a.png"), "small");
    const bytes = statSync(made).size;
    const room = new FileRoom(dir, { ...LITTLE, conversation: bytes });
    expect(room.take(ROBIN, 1)).toBeNull();
    // And makes none when there is no room for it.
    const full = new Previews(dir);
    Object.assign(full, { room: new FileRoom(dir, { ...LITTLE, everyone: 1 }) });
    const path = photo("c.png");
    expect(await full.of(SAM, path, "small")).toBe(path);
  });
});

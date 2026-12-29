/** Pictures made smaller: one to be sent, and one the API refused for its size. */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HEALERS } from "../src/claude/healers.ts";
import { sessionFilePath } from "../src/claude/session-compact.ts";
import { maybeResizeImage } from "../src/media/image-resize.ts";
import { measurePicture } from "../src/media/picture-guard.ts";
import { blankPng } from "./helpers/pictures.ts";

const dir = mkdtempSync(join(tmpdir(), "shrunk-pictures-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const picture = (name: string, width: number, height: number) => {
  writeFileSync(join(dir, name), blankPng(width, height));
  return join(dir, name);
};
const sizeOf = async (path: string) => {
  const p = await measurePicture(path);
  return p && [p.width, p.height];
};

describe("one to be sent", () => {
  test("is made smaller when it is too heavy", async () => {
    const small = await maybeResizeImage(picture("wide.png", 400, 200), 100, 10);
    expect(small).toBe(join(dir, ".resized", "wide-100.jpg"));
    expect(await sizeOf(small)).toEqual([100, 50]);
  });

  test("a new picture under an old name is not sent as the old one", async () => {
    const path = join(dir, "chart.png");
    const draw = (width: number, height: number) =>
      writeFileSync(path, blankPng(width, height, { ballast: 40_000 }));
    draw(400, 200);
    const old = await maybeResizeImage(path, 100, 20_000);
    expect(await sizeOf(old)).toEqual([100, 50]);
    utimesSync(old, new Date(0), new Date(0));
    draw(200, 400);
    expect(await sizeOf(await maybeResizeImage(path, 100, 20_000))).toEqual([50, 100]);
  });

  test("one that claims to be enormous is not opened", async () => {
    const path = picture("bomb.png", 30_000, 30_000);
    expect(await maybeResizeImage(path, 100, 10)).toBe(path);
    expect(existsSync(join(dir, ".resized", "bomb-100.jpg"))).toBe(false);
  });
});

test("one the API refused is made smaller where it is kept, and only that one", async () => {
  const sandbox = join(dir, "sandbox");
  const path = sessionFilePath(sandbox, "s1");
  const folder = dirname(path);
  expect(folder.startsWith(join(homedir(), ".claude", "projects"))).toBe(true);
  expect(basename(folder)).toContain("shrunk-pictures");
  mkdirSync(folder, { recursive: true });
  try {
    const image = (width: number, height: number) => ({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: blankPng(width, height).toString("base64"),
      },
    });
    const line = {
      message: { content: [image(2_400, 1_200), image(300, 200), image(30_000, 30_000)] },
    };
    writeFileSync(path, JSON.stringify(line));
    const deps = { state: { getSession: () => ({ claudeSessionId: "s1" }) }, sandboxPath: sandbox };
    const healed = await HEALERS.image_dim_exceeded!("imessage:dm:x" as never, deps as never);
    expect(healed).toMatchObject({ ok: true, changed: true, detail: "downscaled 1/3 images" });
    const [big, small, bomb] = JSON.parse(readFileSync(path, "utf8")).message.content;
    writeFileSync(join(dir, "healed.jpg"), Buffer.from(big.source.data, "base64"));
    expect(await sizeOf(join(dir, "healed.jpg"))).toEqual([2_000, 1_000]);
    expect([small, bomb]).toEqual([image(300, 200), image(30_000, 30_000)]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

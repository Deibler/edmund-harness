/** Whose a folder is, where two addresses come to one name. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  listSessionFiles,
  resolveSessionFile,
  wipeFiles,
} from "../dashboard/server/services/portalData.ts";
import { ensureSandbox, sandboxDir } from "../src/persona/sandbox.ts";
import { taskKey } from "../src/sessions/key.ts";

const FIRST = "imessage:dm:pat.lee@example.com";
const SECOND = "imessage:dm:pat_lee@example.com";
const THIRD = "imessage:dm:pat+lee@example.com";
const NAME = "dm_pat-lee-example-com";

let root: string;
let before: string | undefined;
beforeEach(() => {
  before = process.env.EDMUND_SANDBOX_ROOT;
  root = mkdtempSync(join(tmpdir(), "sandbox-owner-"));
  process.env.EDMUND_SANDBOX_ROOT = root;
});
afterEach(() => {
  if (before === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = before;
  rmSync(root, { recursive: true, force: true });
});

test("whoever has the folder keeps it, and nobody else is given it", async () => {
  // One made before there were marks: its README is all that says whose it is.
  mkdirSync(join(root, NAME));
  writeFileSync(join(root, NAME, "README.md"), `_Auto-generated; session key: \`${FIRST}\`._\n`);
  writeFileSync(join(root, NAME, "taxes.txt"), "theirs");

  expect(await listSessionFiles(SECOND)).toEqual([]);
  expect(resolveSessionFile(SECOND, "taxes.txt")).toBeNull();
  expect(basename(ensureSandbox(FIRST, null))).toBe(NAME);
  const folders = [FIRST, SECOND, THIRD].map((key) => ensureSandbox(key, null));
  expect(new Set(folders).size).toBe(3);
  expect([FIRST, SECOND, THIRD].map(sandboxDir)).toEqual(folders);
  expect((await listSessionFiles(FIRST)).map((f) => f.name)).toContain("taxes.txt");
  // However it is written, and in a task, an address is one person's.
  expect(sandboxDir("imessage:dm:Pat.Lee@Example.com")).toBe(folders[0]!);
  expect(sandboxDir(taskKey(SECOND, "00000001-aaaa-4bbb-8ccc-dddddddddddd"))).toBe(folders[1]!);
});

test("a folder stays theirs when they tidy it or clear their files", () => {
  const mine = ensureSandbox(FIRST, null);
  mkdirSync(join(mine, "images"));
  rmSync(join(mine, "README.md"));
  expect(sandboxDir(SECOND)).not.toBe(mine);
  wipeFiles(FIRST);
  expect(readdirSync(mine)).toContain("images");
  expect(sandboxDir(SECOND)).not.toBe(mine);
  // What says so names nobody.
  expect(readFileSync(join(mine, ".owner"), "utf8")).toMatch(/^[0-9a-f]{64}$/);
});

test("the second one keeps a folder apart after the first is gone", () => {
  const first = ensureSandbox(FIRST, null);
  const second = ensureSandbox(SECOND, null);
  rmSync(first, { recursive: true });
  expect(sandboxDir(SECOND)).toBe(second);
});

test("a number's folder is named and kept as it was", () => {
  const dir = ensureSandbox("imessage:dm:+15550100001", null);
  expect(basename(dir)).toBe("dm_15550100001");
  expect(readdirSync(dir)).toEqual(["README.md"]);
  expect(sandboxDir("sms:dm:+15550100001")).toBe(dir);
});

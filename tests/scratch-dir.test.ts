import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directClaudeEnv } from "../src/model/direct-env.ts";
import { scratchDir } from "../src/util/scratch-dir.ts";

const made: string[] = [];
function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scratch-dir-")));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("where temporary files go", () => {
  test("beside the sandboxes, when those are linked to another disk", () => {
    const [repo, disk] = [folder(), folder()];
    mkdirSync(join(disk, "sandbox"));
    symlinkSync(join(disk, "sandbox"), join(repo, "sandbox"));
    expect(scratchDir(repo)).toBe(join(disk, "tmp"));
    expect(existsSync(join(disk, "tmp"))).toBe(true);
  });

  test("where they went before, when the sandboxes are not linked", () => {
    const repo = folder();
    mkdirSync(join(repo, "sandbox"));
    expect(scratchDir(repo)).toBeUndefined();
  });

  test("where they went before, when the disk is not mounted", () => {
    const repo = folder();
    symlinkSync(join(repo, "gone", "sandbox"), join(repo, "sandbox"));
    expect(scratchDir(repo)).toBeUndefined();
    expect(existsSync(join(repo, "gone"))).toBe(false);
  });

  test("a worker's TMPDIR is that folder, and an override still wins", () => {
    const expected = scratchDir() ?? process.env.TMPDIR;
    expect(directClaudeEnv().TMPDIR).toBe(expected as string);
    expect(directClaudeEnv({}, "sandboxed").TMPDIR).toBe(expected as string);
    expect(directClaudeEnv({ TMPDIR: "/x" }).TMPDIR).toBe("/x");
  });
});

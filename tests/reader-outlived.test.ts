/**
 * What opens people's files has a time limit, kept by the process that started
 * it. When that process is gone the reader has to end by itself: one ran on a
 * whole core for half an hour after a test run was cut off (2026-12-23).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../src/util/run-command.ts";
import { zip } from "./helpers/workbook.ts";

const ROOT = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "reader-outlived-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const save = (name: string, content: string | Buffer) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};

/** Who is reading a file. By its path, which no other test's reader has. */
const readers = async (path: string) => {
  const { stdout } = await runCommand(["pgrep", "-f", path]);
  return stdout.split("\n").filter(Boolean).map(Number);
};
const until = async (done: () => Promise<boolean>, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return true;
    await Bun.sleep(50);
  }
  return done();
};

/** Start a read in a process of its own, and end that process while it reads. */
async function cutOff(path: string, script: string): Promise<{ began: boolean; ended: boolean }> {
  const starter = save(`${Bun.hash(path)}.ts`, script);
  const child = Bun.spawn([process.execPath, starter], { stdout: "ignore", stderr: "ignore" });
  const began = await until(async () => (await readers(path)).length > 0, 5_000);
  child.kill("SIGKILL");
  await child.exited;
  const ended = await until(async () => (await readers(path)).length === 0, 4_000);
  for (const pid of await readers(path)) process.kill(pid, "SIGKILL");
  return { began, ended };
}

describe("a reader whose starter is gone", () => {
  test("ends by itself: a picture", async () => {
    const path = save("endless.png", "x");
    const forEver = `["BEGIN { while (1) ; }", ${JSON.stringify(path)}]`;
    const result = await cutOff(
      path,
      `import { runShutIn } from ${JSON.stringify(join(ROOT, "src/media/picture-guard.ts"))};
       await runShutIn("/usr/bin/awk", ${forEver}, { from: ${JSON.stringify(path)} }, 1_000);`,
    );
    expect(result).toEqual({ began: true, ended: true });
  });

  test("ends by itself: a spreadsheet", async () => {
    const path = save(
      "endless.xlsx",
      zip({
        "xl/workbook.xml": "<workbook/>",
        "xl/sharedStrings.xml": `<sst>${"<si>".repeat(400_000)}</sst>`,
      }),
    );
    const result = await cutOff(
      path,
      `import { lookInSheet } from ${JSON.stringify(join(ROOT, "dashboard/server/chat/sheet-look.ts"))};
       await lookInSheet("a", ${JSON.stringify(path)}, 1_000);`,
    );
    expect(result).toEqual({ began: true, ended: true });
  });
});

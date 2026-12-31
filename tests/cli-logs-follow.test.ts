/**
 * `edmund logs -f` reads the log through a `tail -F` child, and an orphaned
 * tail never exits: Bun hands it a socket and it carries on after its reader
 * is gone. Until 2026-12-12 only Ctrl-C stopped it, so a `kill`, a closed ssh
 * session or a `| head` each left one following the log for good.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./helpers/wait.ts";

const root = join(import.meta.dir, "..");
const logs = mkdtempSync(join(tmpdir(), "edmund-logs-follow-"));
const line = (text: string) =>
  appendFileSync(join(logs, "daemon.log"), `${new Date().toISOString()} [log] [probe] ${text}\n`);
line("first");

const tails: number[] = [];
afterAll(() => {
  for (const pid of tails) {
    try {
      process.kill(pid);
    } catch {}
  }
  rmSync(logs, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Start a follow and return it with the pid of the tail it runs. */
async function follow(stdout: "ignore" | "pipe"): Promise<{ cli: ChildProcess; tail: number }> {
  const cli = spawn(process.execPath, ["cli/main.ts", "logs", "-f", "--all", "-n", "1"], {
    cwd: root,
    env: { ...process.env, EDMUND_LOGS_DIR: logs },
    stdio: ["ignore", stdout, "ignore"],
  });
  let tail = 0;
  const found = await until(() => {
    const out = spawnSync("pgrep", ["-P", String(cli.pid), "tail"]).stdout.toString();
    tail = Number.parseInt(out, 10) || 0;
    return tail > 0;
  });
  expect(found).toBe(true);
  tails.push(tail);
  return { cli, tail };
}

describe("edmund logs -f stops its tail", () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    test(`when the CLI gets ${signal}`, async () => {
      const { cli, tail } = await follow("ignore");
      cli.kill(signal);
      expect(await until(() => !alive(tail))).toBe(true);
    });
  }

  test("when the signal comes the moment the tail has started", async () => {
    const at = join(logs, "tail.pid");
    const fixture = join(import.meta.dir, "fixtures", "killed-as-it-spawns.ts");
    spawnSync(process.execPath, ["--preload", fixture, "cli/main.ts", "logs", "-f", "--all"], {
      cwd: root,
      env: { ...process.env, EDMUND_LOGS_DIR: logs, CHILD_PID_AT: at },
      stdio: "ignore",
    });
    const tail = Number(readFileSync(at, "utf8"));
    tails.push(tail);
    expect(await until(() => !alive(tail))).toBe(true);
  });

  test("when its reader goes away, at the next line", async () => {
    const { cli, tail } = await follow("pipe");
    await new Promise((resolve) => cli.stdout?.once("data", resolve));
    cli.stdout?.destroy();
    line("after the reader left");
    expect(await until(() => !alive(tail))).toBe(true);
  });
});

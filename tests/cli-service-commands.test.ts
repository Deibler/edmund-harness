/**
 * A command that stops or starts the assistant does what was typed or
 * nothing.
 *
 * `edmund restart --help` restarted all four services on 2026-11-25, with a
 * conversation in flight: the CLI's help says `--help` gives per-command
 * help, and these commands never looked for it or for anything else they did
 * not know. `edmund restart harness`, missing its dashes, restarted
 * everything too.
 *
 * Nothing here runs the CLI: with the guard gone, running it would restart
 * the machine's own services.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../cli/args.ts";
import { Board, withKitchenHost } from "../cli/services/lifecycle.ts";
import { isEverything, resolveTargets, serviceCommandRefusal } from "../cli/services/target.ts";

const typed = (cmd: string, ...argv: string[]) => serviceCommandRefusal(cmd, parse(argv));

describe("a service command", () => {
  test("asked for help, prints its usage and does nothing", () => {
    for (const cmd of ["start", "stop", "restart", "status", "kill"]) {
      for (const flag of ["--help", "-h"]) {
        const r = typed(cmd, flag);
        expect(r?.help).toBe(true);
        expect(r?.text).toContain(`usage: edmund ${cmd} [--harness] [--dashboard] [--fishing]`);
      }
    }
    expect(typed("start", "--help")?.text).toContain("[--local]");
    expect(typed("restart", "--harness", "--help")?.help).toBe(true);
  });

  test("refuses a flag it does not have", () => {
    const r = typed("restart", "--harnes");
    expect(r?.help).toBe(false);
    expect(r?.text).toContain("edmund restart has no flag --harnes, so nothing was done.");
    expect(typed("stop", "--local")?.text).toContain("no flag --local");
    expect(typed("kill", "-f")?.text).toContain("no flag -f");
  });

  test("refuses a service named without its dashes, which used to mean all of them", () => {
    const r = typed("restart", "harness");
    expect(r?.text).toContain('no use for "harness"');
    expect(r?.text).toContain("so nothing was done");
    // The parser reads the word after a flag as its value.
    expect(typed("restart", "--harness", "dashboard")?.text).toContain('no use for "dashboard"');
    expect(resolveTargets(parse(["harness"]))).toEqual(["harness", "dashboard", "fishing"]);
  });

  test("runs as typed when every flag is one it takes", () => {
    expect(typed("restart")).toBeNull();
    expect(typed("restart", "--harness")).toBeNull();
    expect(typed("stop", "--dashboard", "--fishing")).toBeNull();
    expect(typed("start", "--harness", "--local")).toBeNull();
    expect(typed("status")).toBeNull();
  });

  test("is the only kind this holds: other commands read their own arguments", () => {
    expect(typed("logs", "--follow")).toBeNull();
    expect(typed("cron", "delete", "job_1")).toBeNull();
  });

  test("is checked before any command is dispatched", () => {
    const main = readFileSync(join(import.meta.dir, "../cli/main.ts"), "utf8");
    const guard = main.indexOf("const refusal = serviceCommandRefusal(cmd, p);");
    const acted = main.indexOf("if (refusal) {");
    const dispatch = main.indexOf("switch (cmd) {");
    expect(guard).toBeGreaterThan(0);
    expect(acted).toBeGreaterThan(guard);
    expect(dispatch).toBeGreaterThan(acted);
    expect(main.slice(acted, dispatch)).toContain("return;");
  });
});

/**
 * What the three commands did until 2026-11-29, each measured that day:
 * `stop` signalled a job launchd restarts in 25 ms, a fresh `start` waited 20 s
 * a service on a start launchd was holding and then said it had started, and
 * `restart` went through the services one at a time in silence. The launchd
 * side is held in tests/service-lifecycle.test.ts; this is the CLI's.
 */
describe("stop, start and restart", () => {
  const cli = (file: string) => readFileSync(join(import.meta.dir, "../cli", file), "utf8");
  const code = (file: string) =>
    cli(file)
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");

  test("ask service.sh, which knows what launchd does, and never launchctl themselves", () => {
    for (const file of [
      "commands/stop.ts",
      "commands/start.ts",
      "commands/restart.ts",
      "services/lifecycle.ts",
      "services/launchctl.ts",
    ]) {
      expect(code(file)).not.toMatch(/kickstart|bootout|bootstrap|"kill", "SIGTERM"/);
    }
    for (const file of ["commands/stop.ts", "commands/restart.ts", "commands/start.ts"]) {
      expect(code(file)).toContain("runLifecycle(");
    }
  });

  test("run the operation in a session of its own, writing to a file", () => {
    // A restart unloads the job and loads it again. Whatever ends the command
    // in between must not end the script, and a pipe that closes with the
    // command would: the next line the script printed would kill it.
    const src = code("services/launchctl.ts");
    const op = src.slice(src.indexOf("export function serviceOp("));
    const body = op.slice(0, op.indexOf("\nexport function"));
    expect(body).toContain("detached: true");
    expect(body).toContain('stdio: ["ignore", fd, fd]');
    expect(body).not.toContain('"pipe"');
    expect(body).toContain("child.unref()");
  });

  test("act on every unit at once", () => {
    const src = code("services/lifecycle.ts");
    const run = src.slice(src.indexOf("export async function runLifecycle("));
    expect(run).toContain("await Promise.all(");
    expect(src).not.toMatch(/for \(const \w+ of units\) \{?\s*await/);
  });

  test("wait for the thing itself: the process gone, the ready file, the port", () => {
    const src = code("services/lifecycle.ts");
    expect(src).toContain("waitForDaemon(");
    expect(src).toContain("findPortPids(port)");
    expect(src).toContain("!pidAlive(before.pid)");
    // No fixed pause stands in for a check.
    expect(code("commands/restart.ts")).not.toContain("setTimeout");
    expect(code("commands/stop.ts")).not.toContain("setTimeout");
  });

  test("stopping the daemon pauses its sub-agents; restarting it does not", () => {
    const src = code("services/lifecycle.ts");
    const stop = src.slice(
      src.indexOf("async function stopUnit("),
      src.indexOf("async function radarOmegaInBackground("),
    );
    // Both ways the daemon can be found: under launchd, and already unloaded
    // with its agents still working.
    expect(stop.match(/afterDaemonStopped\(/g)?.length).toBe(2);
    const up = src.slice(src.indexOf("async function bringUp("));
    expect(up).not.toContain("pauseAgents");
    expect(up).not.toContain("afterDaemonStopped");
  });

  test("the kitchen host joins a command aimed at everything, never one aimed at a service", () => {
    expect(withKitchenHost(["harness"], false)).toEqual(["harness"]);
    expect(isEverything(parse([]))).toBe(true);
    expect(isEverything(parse(["--dashboard"]))).toBe(false);
  });

  test("off a terminal, one line when a unit moves on and one when it is done", () => {
    const written: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const board = new Board(["harness", "dashboard"], false);
      board.doing("harness", "stopping");
      board.doing("harness", "stopping"); // the same step again says nothing
      board.doing("dashboard", "stopping");
      board.done("dashboard", "ok", "stopped in 0.3 s");
      board.done("harness", "fail", "not stopped. Edmund is on a call");
      board.close();
    } finally {
      process.stdout.write = write;
    }
    const lines = written.join("").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("iMessage daemon: stopping");
    expect(lines[2]).toContain("dashboard");
    expect(lines[2]).toContain("stopped in 0.3 s");
    expect(lines[3]).toContain("not stopped. Edmund is on a call");
    // Nothing that moves the cursor reaches a log or a pipe.
    expect(written.join("")).not.toContain("\x1b[2K");
  });
});

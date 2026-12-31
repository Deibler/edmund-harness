/**
 * What keeps the daemon up, and what lets it go down cleanly.
 *
 * One failed write used to be enough to end it: whatever a plain timer throws
 * ends a bun process, and most of the daemon's timers write something. A stop
 * had the opposite trouble: one step that threw, or waited, kept the rest from
 * running inside the 5 s launchd allows.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperatorAlert } from "../src/alerts/operator-alert.ts";
import { type StopStep, stopInOrder } from "../src/boot/shutdown.ts";
import { ConfigSchema } from "../src/config/config.ts";
import type { CronJob } from "../src/cron/types.ts";
import { transcribeMediaFile } from "../src/media/transcribe.ts";
import { Scheduler } from "../src/scheduler/scheduler.ts";
import { KnownHosts } from "../src/security/watch/hosts.ts";
import { every, guarded } from "../src/util/every.ts";
import { commandOf, pidAlive } from "../src/util/pid.ts";
import { onItsOwnClock } from "./helpers/clock.ts";
import { until } from "./helpers/wait.ts";

const root = mkdtempSync(join(tmpdir(), "stay-up-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const REPO = join(import.meta.dir, "..");

describe("a repeating task", () => {
  test("that throws, or whose promise fails, comes round again", async () => {
    let threw = 0;
    let rejected = 0;
    const a = every(5, "throws", () => {
      threw++;
      throw new Error("no space left on device");
    });
    const b = every(5, "rejects", async () => {
      rejected++;
      throw new Error("no space left on device");
    });
    await until(() => threw >= 3 && rejected >= 3);
    clearInterval(a);
    clearInterval(b);
  });

  test("that keeps failing is not logged every time, and its return is", () => {
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...a) => void lines.push(a.join(" ")));
    const error = spyOn(console, "error").mockImplementation(
      (...a) => void lines.push(a.join(" ")),
    );
    let broken = true;
    const run = guarded("save", () => {
      if (broken) throw new Error("disk");
    });
    for (let i = 0; i < 100; i++) run();
    const failures = lines.length;
    broken = false;
    run();
    run();
    log.mockRestore();
    error.mockRestore();
    // 1, 2, 4, 8, 16, 32, 64
    expect(failures).toBe(7);
    expect(lines.slice(failures).join("\n")).toContain("works again");
    expect(lines).toHaveLength(8);
  });

  test("nothing the daemon loads starts a timer that nobody catches", () => {
    const bare = new Set<string>();
    for (const top of ["src", "integrations"]) {
      for (const rel of new Bun.Glob("**/*.ts").scanSync({ cwd: join(REPO, top) })) {
        if (/node_modules|\/test\/|\.test\.|(^|\/)web\/|client/.test(rel)) continue;
        const file = `${top}/${rel}`;
        if (file === "src/util/every.ts") continue;
        for (const line of readFileSync(join(REPO, file), "utf8").split("\n")) {
          if (/^\s*(\*|\/\/)/.test(line)) continue;
          if (/(?<![\w.])setInterval\(/.test(line)) bare.add(file);
        }
      }
    }
    expect([...bare].sort()).toEqual(Object.keys(BARE).sort());
  });
});

/** Files with a plain timer on purpose, each with its reason. */
const BARE: Record<string, string> = {
  "integrations/printer/src/page.ts": "two of them, in the page's own script, in a browser",
  "integrations/wrapped/src/editor.ts": "prints the seconds; a process of its own",
  "src/agents/keep-alive.ts": "its beat catches for itself, and lasts one tool call",
  "src/util/access-log.ts": "the log itself: `every` logs what failed",
  "src/util/log-sink.ts": "the log itself: `every` logs what failed",
};

describe("a stop", () => {
  const build = (steps: StopStep[], last: StopStep[] = [], budgetMs = 60) => {
    const done: string[] = [];
    const named = (list: StopStep[]) =>
      list.map((s) => ({
        ...s,
        stop: () => {
          done.push(s.what);
          return s.stop();
        },
      }));
    const stop = stopInOrder({
      steps: named(steps),
      last: named(last),
      budgetMs,
      exit: () => void done.push("exit"),
    });
    return { stop, done };
  };
  const ok = (what: string): StopStep => ({ what, stop: () => {} });
  const never = () => new Promise<void>(() => {});

  test("runs every step, whatever the ones before it did", async () => {
    const { stop, done } = build(
      [
        {
          what: "throws",
          stop: () => {
            throw new Error("already closed");
          },
        },
        { what: "rejects", stop: () => Promise.reject(new Error("gone")) },
        { what: "hangs", stop: never },
        ok("after"),
      ],
      [ok("save")],
    );
    await stop();
    expect(done).toEqual(["throws", "rejects", "hangs", "after", "save", "exit"]);
  });

  test(
    "is over inside its budget, however many steps hang",
    onItsOwnClock(async () => {
      const hang = (what: string): StopStep => ({ what, stop: never });
      const { stop, done } = build(
        [hang("a"), hang("b"), hang("c")],
        [{ what: "workers", stop: never, waitMs: 40 }, ok("save")],
        80,
      );
      const began = Date.now();
      await stop();
      expect(Date.now() - began).toBeLessThan(400);
      expect(done.at(-1)).toBe("exit");
      expect(done).toContain("save");
    }),
  );

  test(
    "asked for twice, is done once",
    onItsOwnClock(async () => {
      const { stop, done } = build([{ what: "slow", stop: () => Bun.sleep(20) }]);
      await Promise.all([stop(), stop()]);
      expect(done).toEqual(["slow", "exit"]);
    }),
  );

  test("the daemon's fits in what launchd allows, and saves last", () => {
    const main = readFileSync(join(REPO, "src/main.ts"), "utf8");
    const body = main.slice(main.indexOf("const shutdown = stopInOrder({"));
    const budget = Number(/budgetMs: ([\d_]+)/.exec(body)?.[1]?.replaceAll("_", ""));
    const last = body.slice(body.indexOf("last: ["), body.indexOf("exit:"));
    const waits = [...last.matchAll(/waitMs: ([\d_]+)/g)].map((m) =>
      Number(m[1]!.replaceAll("_", "")),
    );
    expect(waits.length).toBeGreaterThan(0);
    expect(budget + waits.reduce((a, b) => a + b, 0)).toBeLessThan(4_800);
    // Nothing is sent as the workers go: the bridge is stopped before them.
    expect(body.indexOf("stopBridge()")).toBeLessThan(body.indexOf("shutdownWorkerPool()"));
    expect(last).toContain("state.close()");
  });
});

describe("the scheduler, when a fire cannot be recorded", () => {
  test(
    "does not launch it, does not go round and round, and says so",
    onItsOwnClock(async () => {
      const job = {
        id: "j",
        sessionKey: "imessage:dm:+15550101001",
        nextFireMs: Date.now() - 1_000,
        schedule: { kind: "once", atMs: Date.now() - 1_000 },
      } as unknown as CronJob;
      let tries = 0;
      const fired: string[] = [];
      const errors: unknown[] = [];
      const scheduler = new Scheduler({
        store: {
          nextDue: () => job,
          claimFire: () => {
            tries++;
            throw new Error("database or disk is full");
          },
          endFire: () => {},
        } as never,
        onFire: async (j) => void fired.push(j.id),
        onError: (err) => void errors.push(err),
      });
      scheduler.start();
      await Bun.sleep(60);
      scheduler.stop();
      expect(fired).toEqual([]);
      expect(tries).toBe(1);
      expect(String(errors[0])).toContain("disk is full");
    }),
  );

  test("the daemon hears of what the scheduler could not do", () => {
    const main = readFileSync(join(REPO, "src/main.ts"), "utf8");
    const made = main.slice(main.indexOf("new Scheduler({"));
    expect(made.slice(0, made.indexOf("\n  });"))).toContain("onError: (err) =>");
  });
});

describe("an alert", () => {
  test("that cannot be sent does not throw at whoever raised it", async () => {
    const alert = new OperatorAlert({
      operatorHandle: "+15550101002",
      minIntervalMinutes: 30,
      store: {
        lastDeliveredAt: () => {
          throw new Error("disk I/O error");
        },
      } as never,
      send: (async () => ({ ok: true })) as never,
    });
    expect(await alert.notify({ category: "x", error: "y" })).toBe(false);
  });
});

describe("the sites reached before", () => {
  test("are kept to a number that can still be saved", () => {
    const file = join(root, "known-hosts.json");
    const known = new KnownHosts(file);
    for (let i = 0; i < 12_000; i++) known.note(`site-${i}.net`, 1_000 + i);
    known.flush();
    const saved = Object.keys(JSON.parse(readFileSync(file, "utf8")));
    expect(saved.length).toBeLessThanOrEqual(10_000);
    // The newest stay; the oldest went.
    expect(saved).toContain("site-11999.net");
    expect(saved).not.toContain("site-0.net");
  });
});

describe("a conversion that fails", () => {
  test("leaves no half of a file for the next request to take", async () => {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    // Writes part of the file, then dies.
    writeFileSync(join(bin, "afconvert"), '#!/bin/sh\nprintf half > "$6"\nexit 1\n');
    chmodSync(join(bin, "afconvert"), 0o755);
    const note = join(root, "note.caf");
    writeFileSync(note, "x");
    const config = ConfigSchema.parse({
      paths: { data_dir: join(root, "data") },
      self: { handles: [] },
      identity: {},
      allowlist: {},
      // Never used: the conversion comes first, and fails.
      keys: { openrouter: "not-a-key" },
    });
    const was = process.env.PATH;
    process.env.PATH = `${bin}:${was}`;
    try {
      await expect(transcribeMediaFile(note, config)).rejects.toThrow("afconvert");
    } finally {
      process.env.PATH = was;
    }
    expect(readdirSync(join(root, "data", "media", "transcode"))).toEqual([]);
  });
});

describe("a pid read from a file", () => {
  test("is asked what it is before it is signaled", async () => {
    expect(await commandOf(process.pid)).toContain("bun");
    expect(pidAlive(process.pid)).toBe(true);
    const child = Bun.spawn(["/usr/bin/true"]);
    await child.exited;
    expect(await commandOf(child.pid)).toBe("");
    expect(pidAlive(child.pid)).toBe(false);
    expect(pidAlive(null)).toBe(false);
    const tool = readFileSync(join(REPO, "src/mcp/tools/typing.ts"), "utf8");
    expect(tool.indexOf("commandOf(prev)")).toBeGreaterThan(-1);
    expect(tool.indexOf("commandOf(prev)")).toBeLessThan(
      tool.indexOf('process.kill(prev, "SIGTERM")'),
    );
  });
});

describe("a stray rejection", () => {
  test("is survived once the daemon is ready, and not before", async () => {
    const script = join(root, "stray.ts");
    const body = (ready: boolean) => `
      import { surviveStrayRejections } from "${REPO}/src/util/every.ts";
      ${ready ? "surviveStrayRejections();" : ""}
      // The daemon always has a timer running; without one bun lets it pass.
      setInterval(() => {}, 5);
      setTimeout(() => void Promise.reject(new Error("nobody waited")), 10);
      setTimeout(() => {
        console.log("still here");
        process.exit(0);
      }, 80);`;
    const out = async (ready: boolean) => {
      writeFileSync(script, body(ready));
      const p = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "ignore" });
      return new Response(p.stdout).text();
    };
    expect(await out(true)).toContain("still here");
    expect(await out(false)).not.toContain("still here");
    const main = readFileSync(join(REPO, "src/main.ts"), "utf8");
    expect(main.indexOf("surviveStrayRejections();")).toBeGreaterThan(
      main.indexOf("markDaemonReady(dataDir"),
    );
  });
});

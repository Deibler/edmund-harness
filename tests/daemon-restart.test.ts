/**
 * Restarting the daemon on purpose (src/util/daemon-restart.ts).
 *
 * 2026-11-26: the assistant restarted itself with `launchctl kickstart` from
 * a script of its own. The next start was refused, launchd retried every
 * 30 s, and nothing told anyone: its reminder to check was inside the daemon
 * that never came back. These hold the three things that were missing: the
 * start is tried before the restart, the restart is watched from outside,
 * and somebody is told either way.
 *
 * Nothing here can reach the real daemon. The supervisor is run against a
 * `launchctl` that is a script in a temp folder AND a job label that does
 * not exist, so that either one alone would keep it away from launchd.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { daemonBusy } from "../src/boot/busy.ts";
import { reportRestartAtBoot, startRestartWatch } from "../src/boot/restart-watch.ts";
import { ConfigSchema } from "../src/config/config.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { assembleCoreTools } from "../src/mcp/server.ts";
import { daemonTools, isOperatorConversation } from "../src/mcp/tools/daemon.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import {
  DAEMON_ENTRY,
  type LaunchdState,
  type Preflight,
  type RestartRequest,
  SUPERVISOR_SCRIPT,
  errLogSize,
  lastStartError,
  markDaemonReady,
  preflightBoot,
  readDaemonReady,
  readRestartRequest,
  requestRestart,
  restartRequestPath,
  waitForDaemon,
  writeRestartRequest,
} from "../src/util/daemon-restart.ts";
import { until } from "./helpers/wait.ts";

const REPO = join(import.meta.dir, "..");
const MINIMAL_CONFIG = "[self]\nhandles = []\n\n[allowlist]\ndm = []\ngroups = []\n\n[identity]\n";
/** What every refused start said on 2026-11-26, as launchd kept it. */
const REFUSED = `[fatal] 171 |  * empty state beside the real one.
176 |   throw new Error(
                  ^
error: /x/data is in the old layout (state.db at the top). Stop every harness service and run: edmund data migrate --apply
      at assertMigrated (/x/src/util/data-migrate.ts:176:13)
      at main (/x/src/main.ts:154:3)

`;

let root = "";
let dataDir = "";
let logsDir = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daemon-restart-"));
  dataDir = join(root, "data");
  logsDir = join(root, "logs");
  mkdirSync(dataDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function script(body: string): string {
  const path = join(root, `entry-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(path, body);
  return path;
}

describe("asking whether the daemon would start", () => {
  test("passes only when the entry point ran its checks and said so", async () => {
    const ok = await preflightBoot(root, {
      entry: script('if (process.env.EDMUND_PREFLIGHT === "1") console.log("[preflight] ok");'),
    });
    expect(ok.ok).toBe(true);
    // An entry point that knows nothing of the flag must not read as a pass:
    // it would be a daemon started beside the real one.
    const deaf = await preflightBoot(root, { entry: script('console.log("booted");') });
    expect(deaf).toMatchObject({ ok: false });
    expect((deaf as { detail: string }).detail).toContain("does not know EDMUND_PREFLIGHT");
  });

  test("says what a failed start said: a throw, a file that does not parse, a missing import", async () => {
    const refused = await preflightBoot(root, {
      entry: script('throw new Error("storage disk not mounted: sandbox");'),
    });
    expect(refused).toMatchObject({ ok: false });
    expect((refused as { detail: string }).detail).toContain("storage disk not mounted: sandbox");
    const broken = await preflightBoot(root, { entry: script("const x = {;\n") });
    expect(broken.ok).toBe(false);
    const missing = await preflightBoot(root, {
      entry: script('import { nothing } from "./no-such-module.ts";\nconsole.log(nothing);'),
    });
    expect(missing.ok).toBe(false);
    expect((missing as { detail: string }).detail).toMatch(/no-such-module/);
  });

  test("an entry point that never finishes is a failure, not a wait", async () => {
    const hung = await preflightBoot(root, {
      entry: script("await new Promise((r) => setTimeout(r, 30_000));"),
      timeoutMs: 300,
    });
    expect(hung).toMatchObject({ ok: false });
    expect((hung as { detail: string }).detail).toContain("no answer in");
  });

  /** A checkout's worth of what the real entry point reads, in a temp folder. */
  function fakeCheckout(): string {
    const dir = join(root, "checkout");
    mkdirSync(join(dir, "data", "db"), { recursive: true });
    writeFileSync(join(dir, "config.toml"), MINIMAL_CONFIG);
    return dir;
  }
  const listing = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((e) => relative(dir, join(e.parentPath, e.name)))
      .sort();

  test("the real entry point loads whole, passes on a sound folder, and changes nothing", async () => {
    const dir = fakeCheckout();
    writeFileSync(join(dir, "data", "db", "state.db"), "the real one");
    // An empty stray: a real start sweeps it aside. Asking must not.
    writeFileSync(join(dir, "data", "state.db"), "");
    const before = listing(dir);
    const result = await preflightBoot(dir, { entry: DAEMON_ENTRY });
    expect(result).toMatchObject({ ok: true });
    expect(listing(dir)).toEqual(before);
  });

  test("the real entry point refuses what a start would refuse, with the same words", async () => {
    const dir = fakeCheckout();
    writeFileSync(join(dir, "data", "db", "state.db"), "the real one");
    writeFileSync(join(dir, "data", "state.db"), "somebody wrote here");
    const result = await preflightBoot(dir, { entry: DAEMON_ENTRY });
    expect(result).toMatchObject({ ok: false });
    expect((result as { detail: string }).detail).toContain(
      "state.db at the top and in db/ as well",
    );
    // And with no config at all, as a checkout that was never set up.
    rmSync(join(dir, "config.toml"));
    const unset = await preflightBoot(dir, { entry: DAEMON_ENTRY });
    expect((unset as { detail: string }).detail).toContain("config not found");
  });

  test("the scripts are where they are started from", () => {
    expect(relative(REPO, DAEMON_ENTRY)).toBe("src/main.ts");
    expect(relative(REPO, SUPERVISOR_SCRIPT)).toBe("scripts/restart-supervisor.ts");
    expect(existsSync(SUPERVISOR_SCRIPT)).toBe(true);
    // The entry point leaves before the first thing that writes.
    const main = readFileSync(DAEMON_ENTRY, "utf8");
    const leaves = main.indexOf('process.env.EDMUND_PREFLIGHT === "1"');
    expect(leaves).toBeGreaterThan(0);
    const prepares = readFileSync(join(REPO, "src/boot/prepare.ts"), "utf8");
    const prepare = prepares.slice(prepares.indexOf("export function prepareProcess("));
    for (const writes of ["hardenHarnessPermissions(", "prepareDataFolder(", "installLogSink("])
      expect([writes, prepare.includes(writes)]).toEqual([writes, true]);
    for (const writes of ["prepareProcess(", "guardTurnWorkers("]) {
      expect(main.indexOf(writes, main.indexOf("async function main()"))).toBeGreaterThan(leaves);
    }
  });
});

describe("a request", () => {
  test("is one at a time: a second ask answers with the first", () => {
    const first = requestRestart(dataDir, {
      reason: " load the new tripwire ",
      sessionKey: "imessage:dm:+15550100001",
      maxWaitMs: 60_000,
      nowMs: 1_000,
    });
    expect(first.alreadyWaiting).toBe(false);
    expect(first.request).toMatchObject({
      reason: "load the new tripwire",
      sessionKey: "imessage:dm:+15550100001",
      requestedAtMs: 1_000,
      deadlineMs: 61_000,
    });
    const second = requestRestart(dataDir, {
      reason: "again",
      sessionKey: "imessage:dm:+15550100002",
      maxWaitMs: 5,
    });
    expect(second.alreadyWaiting).toBe(true);
    expect(second.request.id).toBe(first.request.id);
    expect(readRestartRequest(dataDir)?.reason).toBe("load the new tripwire");
  });
});

describe("waiting for the daemon", () => {
  const fast = { pollMs: 5, alive: () => true };
  const state = (runs: number): LaunchdState => ({ running: true, pid: 1, runs, lastExit: 0 });

  test("is satisfied only by another process that finished booting after the restart", async () => {
    // The old daemon's own marker, and a new process's marker from before.
    markDaemonReady(dataDir, 0, 111, 5_000);
    const old = await waitForDaemon(dataDir, {
      ...fast,
      notPid: 111,
      afterMs: 1_000,
      timeoutMs: 40,
      state: () => state(3),
    });
    expect(old).toMatchObject({ ok: false, why: "not ready in time" });
    markDaemonReady(dataDir, 0, 222, 500);
    const stale = await waitForDaemon(dataDir, {
      ...fast,
      notPid: 111,
      afterMs: 1_000,
      timeoutMs: 40,
      state: () => state(3),
    });
    expect(stale.ok).toBe(false);
    // A marker naming a process that is gone is not a daemon.
    markDaemonReady(dataDir, 0, 222, 5_000);
    const dead = await waitForDaemon(dataDir, {
      ...fast,
      alive: () => false,
      notPid: 111,
      afterMs: 1_000,
      timeoutMs: 40,
      state: () => state(3),
    });
    expect(dead.ok).toBe(false);
    const back = await waitForDaemon(dataDir, {
      ...fast,
      notPid: 111,
      afterMs: 1_000,
      timeoutMs: 1_000,
      state: () => state(3),
    });
    expect(back).toMatchObject({ ok: true, ready: { pid: 222, readyAtMs: 5_000 } });
  });

  test("gives up early once launchd has had to start it again and again", async () => {
    let runs = 25;
    const result = await waitForDaemon(dataDir, {
      ...fast,
      notPid: 111,
      afterMs: 0,
      timeoutMs: 600_000,
      giveUpAfterStarts: 2,
      state: () => state(runs++),
    });
    expect(result).toMatchObject({ ok: false, why: "it keeps exiting" });
  });

  test("the reason a start failed is the error launchd kept, not the code around it", () => {
    mkdirSync(join(logsDir, "services"), { recursive: true });
    const log = join(logsDir, "services", "launchd.err.log");
    expect(lastStartError(log)).toBeNull();
    writeFileSync(log, REFUSED.repeat(3));
    expect(lastStartError(log)).toBe(
      "error: /x/data is in the old layout (state.db at the top). Stop every harness service and run: edmund data migrate --apply",
    );
    // The file keeps every earlier failure. Only what was said since the
    // restart began is this restart's reason.
    const before = errLogSize(log);
    expect(lastStartError(log, before)).toBeNull();
    appendFileSync(log, "error: Cannot find module './gone.ts' from 'src/main.ts'\n\n");
    expect(lastStartError(log, before)).toBe(
      "error: Cannot find module './gone.ts' from 'src/main.ts'",
    );
    // Rotated since: shorter than it was, so all of it is new.
    writeFileSync(log, "error: short\n");
    expect(lastStartError(log, before)).toBe("error: short");
  });
});

describe("the daemon carrying out a request", () => {
  type Harness = {
    watch: ReturnType<typeof startRestartWatch>;
    told: Array<{ sessionKey: string; event: string }>;
    started: RestartRequest[];
    set: (s: { idle?: boolean; now?: number; preflight?: Preflight }) => void;
    preflights: () => number;
  };
  function harness(): Harness {
    let idle = true;
    let now = 10_000;
    let preflight: Preflight = { ok: true, ms: 7 };
    let preflights = 0;
    const told: Harness["told"] = [];
    const started: RestartRequest[] = [];
    const watch = startRestartWatch({
      dataDir,
      logsDir,
      isIdle: () => idle,
      notify: (sessionKey, event) => told.push({ sessionKey, event }),
      preflight: async () => {
        preflights++;
        return preflight;
      },
      startSupervisor: (request) => started.push(request),
      quietMs: 15_000,
      pollMs: 3_600_000,
      nowMs: () => now,
    });
    return {
      watch,
      told,
      started,
      preflights: () => preflights,
      set: (s) => {
        if (s.idle !== undefined) idle = s.idle;
        if (s.now !== undefined) now = s.now;
        if (s.preflight !== undefined) preflight = s.preflight;
      },
    };
  }
  const ask = (nowMs = 10_000, maxWaitMs = 3_600_000) =>
    requestRestart(dataDir, {
      reason: "load the watch change",
      sessionKey: "imessage:dm:+15550100001",
      maxWaitMs,
      nowMs,
    }).request;

  test("waits for a quiet spell, and a turn that starts in it begins the wait again", async () => {
    const h = harness();
    try {
      ask();
      h.set({ idle: false });
      await h.watch.tick();
      h.set({ idle: true, now: 20_000 });
      await h.watch.tick(); // quiet since 20 s
      h.set({ now: 30_000 });
      await h.watch.tick(); // 10 s of quiet: not yet
      expect(h.started).toHaveLength(0);
      h.set({ idle: false, now: 31_000 });
      await h.watch.tick(); // a message came in
      h.set({ idle: true, now: 32_000 });
      await h.watch.tick();
      h.set({ now: 46_000 });
      await h.watch.tick(); // 14 s since 32 s
      expect(h.started).toHaveLength(0);
      expect(h.preflights()).toBe(0);
      h.set({ now: 47_000 });
      await h.watch.tick();
      expect(h.preflights()).toBe(1);
      expect(h.started).toHaveLength(1);
      expect(h.started[0]).toMatchObject({ startedAtMs: 47_000, oldPid: process.pid });
      // On disk too: the daemon that comes back reads it there.
      expect(readRestartRequest(dataDir)).toMatchObject({
        startedAtMs: 47_000,
        oldPid: process.pid,
      });
      // Handed over once, however many ticks follow.
      h.set({ now: 60_000 });
      await h.watch.tick();
      expect(h.started).toHaveLength(1);
      expect(h.told).toEqual([]);
    } finally {
      h.watch.stop();
    }
  });

  test("a scheduled job is not quiet, though no message started it", async () => {
    // 2026-12-29: two restarts cut off jobs in the middle of their work,
    // because only a turn that a message had started was counted.
    const locks = new SessionLocks();
    const { promise: working, resolve: finish } = Promise.withResolvers<void>();
    const job = locks.withLock("mirror:editor", () => working);
    await Bun.sleep(0);
    expect(daemonBusy(locks)).toBe(true);
    finish();
    await job;
    expect(daemonBusy(locks)).toBe(false);

    const main = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");
    const watch = main.slice(main.indexOf("restartWatch = startRestartWatch({"));
    expect(watch.slice(0, watch.indexOf("});"))).toContain("!daemonBusy(locks)");
  });

  test("does not restart into a start that would fail, and says why to whoever asked", async () => {
    const h = harness();
    try {
      ask();
      h.set({
        preflight: {
          ok: false,
          ms: 3,
          detail: "SyntaxError: Unexpected token in src/watch/service.ts",
        },
      });
      await h.watch.tick();
      h.set({ now: 30_000 });
      await h.watch.tick();
      expect(h.started).toHaveLength(0);
      expect(readRestartRequest(dataDir)).toBeNull();
      expect(h.told).toHaveLength(1);
      expect(h.told[0]!.sessionKey).toBe("imessage:dm:+15550100001");
      expect(h.told[0]!.event).toContain("[Daemon restart refused]");
      expect(h.told[0]!.event).toContain("Unexpected token in src/watch/service.ts");
      expect(h.told[0]!.event).toContain("still running");
    } finally {
      h.watch.stop();
    }
  });

  test("a message that arrives while the start is being checked puts the restart off", async () => {
    let idle = true;
    const started: RestartRequest[] = [];
    let now = 10_000;
    const watch = startRestartWatch({
      dataDir,
      logsDir,
      isIdle: () => idle,
      notify: () => {},
      preflight: async () => {
        idle = false;
        return { ok: true, ms: 1 };
      },
      startSupervisor: (r) => started.push(r),
      quietMs: 15_000,
      pollMs: 3_600_000,
      nowMs: () => now,
    });
    try {
      ask();
      await watch.tick();
      now = 30_000;
      await watch.tick();
      expect(started).toHaveLength(0);
      expect(readRestartRequest(dataDir)?.startedAtMs).toBeUndefined();
    } finally {
      watch.stop();
    }
  });

  test("gives up at the deadline, and when a handover never restarted it, and says so each time", async () => {
    const h = harness();
    try {
      ask(10_000, 60_000);
      h.set({ idle: false, now: 80_000 });
      await h.watch.tick();
      expect(readRestartRequest(dataDir)).toBeNull();
      expect(h.told[0]!.event).toContain("[Daemon restart not done]");
      expect(h.told[0]!.event).toContain("never a quiet moment");

      // Handed over, and two minutes on this same process is still here.
      writeRestartRequest(dataDir, { ...ask(100_000), startedAtMs: 100_000, oldPid: process.pid });
      h.set({ idle: true, now: 150_000 });
      await h.watch.tick();
      expect(h.told).toHaveLength(1);
      h.set({ now: 100_000 + 121_000 });
      await h.watch.tick();
      expect(readRestartRequest(dataDir)).toBeNull();
      expect(h.told[1]!.event).toContain("[Daemon restart did not happen]");
      expect(h.started).toHaveLength(0);
    } finally {
      h.watch.stop();
    }
  });
});

describe("the daemon that comes back", () => {
  const told: Array<{ sessionKey: string; event: string }> = [];
  const notify = (sessionKey: string, event: string) => told.push({ sessionKey, event });
  beforeEach(() => {
    told.length = 0;
  });
  const handed = (extra: Partial<RestartRequest> = {}): RestartRequest => ({
    id: "restart_x",
    reason: "load the watch change",
    sessionKey: "imessage:dm:+15550100001",
    requestedAtMs: 1_000,
    deadlineMs: 9_999_999,
    startedAtMs: 50_000,
    oldPid: 1,
    ...extra,
  });

  test("tells the conversation that asked how long it was down, and clears the request", () => {
    writeRestartRequest(dataDir, handed());
    const report = reportRestartAtBoot({ dataDir, bootStartedMs: 51_000, notify, nowMs: 59_000 });
    expect(report).toEqual({ id: "restart_x", downMs: 9_000, failedFirst: false });
    expect(told).toHaveLength(1);
    expect(told[0]!.sessionKey).toBe("imessage:dm:+15550100001");
    expect(told[0]!.event).toContain("[Daemon restart finished]");
    expect(told[0]!.event).toContain("answering again 9 s later");
    expect(readRestartRequest(dataDir)).toBeNull();
    // Once: the next boot has nothing to report.
    expect(reportRestartAtBoot({ dataDir, bootStartedMs: 51_000, notify })).toBeNull();
    expect(told).toHaveLength(1);
  });

  test("says so when the starts failed first, and whether the operator was reached", () => {
    writeRestartRequest(
      dataDir,
      handed({
        failure: {
          atMs: 120_000,
          error: "error: /x/data is in the old layout",
          operatorTold: false,
        },
      }),
    );
    reportRestartAtBoot({ dataDir, bootStartedMs: 600_000, notify, nowMs: 650_000 });
    expect(told[0]!.event).toContain("[Daemon restart finished, after failing]");
    expect(told[0]!.event).toContain("did not start again for 10 min");
    expect(told[0]!.event).toContain("error: /x/data is in the old layout");
    expect(told[0]!.event).toContain("could NOT be texted");
    writeRestartRequest(
      dataDir,
      handed({ failure: { atMs: 120_000, error: "e", operatorTold: true } }),
    );
    reportRestartAtBoot({ dataDir, bootStartedMs: 600_000, notify, nowMs: 650_000 });
    expect(told[1]!.event).toContain("The operator was texted");
  });

  test("answers a request that something else restarted the daemon before, and leaves a newer one waiting", () => {
    writeRestartRequest(dataDir, handed({ startedAtMs: undefined, oldPid: undefined }));
    reportRestartAtBoot({ dataDir, bootStartedMs: 51_000, notify, nowMs: 59_000 });
    expect(told[0]!.event).toContain("restarted another way");
    expect(readRestartRequest(dataDir)).toBeNull();
    // Asked of this very daemon, after it booted: not this boot's to answer.
    writeRestartRequest(
      dataDir,
      handed({ startedAtMs: undefined, oldPid: undefined, requestedAtMs: 70_000 }),
    );
    expect(
      reportRestartAtBoot({ dataDir, bootStartedMs: 51_000, notify, nowMs: 80_000 }),
    ).toBeNull();
    expect(readRestartRequest(dataDir)).not.toBeNull();
    expect(told).toHaveLength(1);
  });
});

describe("the tool", () => {
  function ctx(sessionKey: string, operator = "+15550100001", tier = "operator"): ToolContext {
    const config = ConfigSchema.parse({
      self: { handles: [] },
      allowlist: { dm: [], groups: [] },
      identity: {},
      alerts: { operator_handle: operator },
    });
    config.paths.data_dir = dataDir;
    return {
      config,
      cron: null,
      chatDb: null,
      contacts: null,
      sessionKey,
      chatGuids: [],
      sandboxPath: root,
      dataDir,
      bgJobs: null,
      guestTier: tier === "keyed-guest" ? "keyed-guest" : null,
      sessionTier: tier,
    } as unknown as ToolContext;
  }
  const has = (c: ToolContext) => assembleCoreTools(c).some((t) => t.name === "restart_daemon");

  test("is in the operator's own conversation and no other", () => {
    expect(has(ctx("imessage:dm:+15550100001"))).toBe(true);
    // Another person with the full loadout, a group, a contact, a guest,
    // a deployment with no operator named.
    expect(has(ctx("imessage:dm:+15550100002"))).toBe(false);
    expect(has(ctx("imessage:group:any;+;abc123"))).toBe(false);
    expect(has(ctx("imessage:dm:+15550100001", "+15550100001", "keyed-guest"))).toBe(false);
    expect(has(ctx("imessage:dm:+15550100001", ""))).toBe(false);
    expect(isOperatorConversation(ctx("imessage:dm:+15550100001", "+1 (555) 010-0001"))).toBe(true);
  });

  test("checks the start before asking for anything, and asks for nothing when it would fail", async () => {
    const c = ctx("imessage:dm:+15550100001");
    const failing = daemonTools(c, {
      preflight: async () => ({
        ok: false,
        ms: 2,
        detail: "error: Cannot find module './gone.ts'",
      }),
    })[0]!;
    const refused = await failing.handler({ reason: "load my change" });
    expect(refused.isError).toBe(true);
    expect((refused.content[0] as { text: string }).text).toContain("NOT restarted");
    expect((refused.content[0] as { text: string }).text).toContain(
      "Cannot find module './gone.ts'",
    );
    expect(existsSync(restartRequestPath(dataDir))).toBe(false);

    let checks = 0;
    const passing = daemonTools(c, {
      preflight: async () => {
        checks++;
        return { ok: true, ms: 250 };
      },
    })[0]!;
    const scheduled = await passing.handler({ reason: "load my change", max_wait_minutes: 5 });
    expect(scheduled.isError).toBeUndefined();
    expect((scheduled.content[0] as { text: string }).text).toContain("Restart scheduled");
    const request = readRestartRequest(dataDir)!;
    expect(request).toMatchObject({
      reason: "load my change",
      sessionKey: "imessage:dm:+15550100001",
    });
    expect(request.deadlineMs - request.requestedAtMs).toBe(5 * 60_000);
    const again = await passing.handler({ reason: "and again" });
    expect((again.content[0] as { text: string }).text).toContain("already waiting");
    expect(readRestartRequest(dataDir)!.id).toBe(request.id);
    expect(checks).toBe(2);
  });
});

describe("the supervisor", () => {
  const LABEL = "com.edmund-harness.test-does-not-exist";
  /** A `launchctl` that records what it was asked and restarts nothing. */
  function fakeLaunchctl(onKick = "true") {
    const dir = join(root, "fake");
    mkdirSync(dir);
    writeFileSync(join(dir, "runs"), "25");
    const path = join(dir, "launchctl");
    writeFileSync(
      path,
      `#!/bin/bash
echo "$@" >> "${dir}/calls"
if [ "$1" = "kickstart" ]; then
  if [ -f "${dir}/kick-fails" ]; then echo "Could not find service" >&2; exit 113; fi
  ${onKick}
  exit 0
fi
printf 'gui/502/x = {\\n\\tstate = running\\n\\tpid = 4242\\n\\truns = %s\\n\\tlast exit code = 1\\n}\\n' "$(cat "${dir}/runs")"
if [ -f "${dir}/keeps-exiting" ]; then echo $(( $(cat "${dir}/runs") + 1 )) > "${dir}/runs"; fi
`,
    );
    chmodSync(path, 0o755);
    return {
      path,
      calls: () =>
        existsSync(join(dir, "calls"))
          ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n")
          : [],
      /** From now on launchd has started the job once more each time it is asked. */
      keepsExiting: () => writeFileSync(join(dir, "keeps-exiting"), ""),
    };
  }
  function supervise(launchctl: string, extra: string[] = []) {
    // A folder of its own to run in, with a config that has no SMS: nothing
    // is sent to anyone.
    writeFileSync(join(root, "config.toml"), MINIMAL_CONFIG);
    return Bun.spawn(
      [
        process.execPath,
        SUPERVISOR_SCRIPT,
        "--data-dir",
        dataDir,
        "--logs-dir",
        logsDir,
        "--old-pid",
        "999999",
        "--label",
        LABEL,
        "--launchctl",
        launchctl,
        "--poll-ms",
        "25",
        ...extra,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
  }
  const journal = () => readFileSync(join(logsDir, "services", "restart.log"), "utf8");
  const request = (): RestartRequest => ({
    id: "restart_x",
    reason: "load the watch change",
    sessionKey: "imessage:dm:+15550100001",
    requestedAtMs: Date.now(),
    deadlineMs: Date.now() + 60_000,
    startedAtMs: Date.now(),
    oldPid: 999999,
  });
  /** The daemon coming back: this test's own process stands in for it. */
  const comeBack = () => markDaemonReady(dataDir, Date.now(), process.pid, Date.now() + 5);

  test("restarts the job it was given, sees the daemon ready, and leaves the request alone", async () => {
    const fake = fakeLaunchctl();
    writeRestartRequest(dataDir, request());
    const run = supervise(fake.path, ["--ready-timeout-ms", "600000"]);
    await until(() => fake.calls().length > 0);
    comeBack();
    expect(await run.exited).toBe(0);
    expect(fake.calls()[0]).toBe(`kickstart -k gui/${process.getuid?.()}/${LABEL}`);
    expect(journal()).toContain(`ready again as pid ${process.pid}`);
    expect(readRestartRequest(dataDir)?.failure).toBeUndefined();
    expect(readDaemonReady(dataDir)?.pid).toBe(process.pid);
  });

  test("a daemon that does not come back is written down with what its start said, and watched until it does", async () => {
    mkdirSync(join(logsDir, "services"), { recursive: true });
    const errLog = join(logsDir, "services", "launchd.err.log");
    // What the refused start prints, once the restart is under way.
    const refused = join(root, "refused");
    writeFileSync(refused, REFUSED);
    const fake = fakeLaunchctl(`cat "${refused}" >> "${errLog}"`);
    // Last week's failure is still in the file. It is not this one's reason.
    writeFileSync(errLog, "error: storage disk not mounted: sandbox\n\n");
    writeRestartRequest(dataDir, request());
    const run = supervise(fake.path, ["--ready-timeout-ms", "300", "--watch-ms", "600000"]);
    // Up again only after the supervisor has called it failed.
    await until(() => readRestartRequest(dataDir)?.failure !== undefined);
    comeBack();
    expect(await run.exited).toBe(0);
    const failure = readRestartRequest(dataDir)?.failure;
    expect(failure?.error).toContain("is in the old layout (state.db at the top)");
    expect(failure?.error).not.toContain("storage disk not mounted");
    // No SMS is set up here, and the request says so for the asker to be told.
    expect(failure?.operatorTold).toBe(false);
    expect(journal()).toContain("NOT ready after");
    expect(journal()).toContain("operator not texted: SMS is off");
    expect(journal()).toMatch(/ready again as pid \d+, \d+ min after the restart began/);
  });

  test("a start that keeps being refused is called failed long before the full wait", async () => {
    const fake = fakeLaunchctl();
    writeRestartRequest(dataDir, request());
    fake.keepsExiting();
    // Ten minutes, if it waited them out: longer than any test may take.
    const run = supervise(fake.path, ["--ready-timeout-ms", "600000", "--watch-ms", "300"]);
    expect(await run.exited).toBe(2);
    expect(journal()).toContain("it keeps exiting");
    expect(readRestartRequest(dataDir)?.failure).toBeDefined();
    expect(journal()).toContain("giving up the watch");
  });

  test("when launchctl refuses, nothing is called a failed start: the daemon was never touched", async () => {
    const fake = fakeLaunchctl();
    writeFileSync(join(root, "fake", "kick-fails"), "");
    writeRestartRequest(dataDir, request());
    const run = supervise(fake.path);
    expect(await run.exited).toBe(1);
    expect(journal()).toContain("launchctl kickstart failed (exit 113): Could not find service");
    expect(readRestartRequest(dataDir)?.failure).toBeUndefined();
  });

  test("the daemon starts it detached, with the folders it needs", () => {
    const watch = readFileSync(join(REPO, "src/boot/restart-watch.ts"), "utf8");
    expect(watch).toContain("SUPERVISOR_SCRIPT,");
    expect(watch).toMatch(/detached: true, stdio: "ignore"/);
    expect(watch).toContain("child.unref()");
    // And nothing in the daemon or its tools restarts it another way.
    for (const file of [
      "src/boot/restart-watch.ts",
      "src/mcp/tools/daemon.ts",
      "src/util/daemon-restart.ts",
    ]) {
      expect(readFileSync(join(REPO, file), "utf8")).not.toMatch(/"kickstart"/);
    }
  });
});

/**
 * A sub-agent that a shutdown cuts off is started again in the conversation
 * it was in.
 *
 * Measured on the live store, 2026-11-28: a reboot cut off a team of six,
 * each 24 to 25 minutes into its work. Nothing started them again. Their rows
 * stayed `running` with nobody behind them, the parent cancelled all six and
 * began six more from nothing. Before that, a runner stopped by a shutdown's
 * SIGTERM settled its own run as failed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore } from "../src/agents/job-store.ts";
import { isResultEvent } from "../src/agents/messages.ts";
import { endFinishedJobs, ringNews } from "../src/agents/news.ts";
import { AGENT_LIMITS, reapStuckAgents } from "../src/agents/reaper.ts";
import {
  INTERRUPTED_GRACE_MS,
  MAX_RESUMES,
  RESUME_MAX_AGE_MS,
  pauseAgents,
  resumeInterruptedAgents,
  sessionIdFromLog,
  settleStoppedByHand,
} from "../src/agents/resume.ts";
import { type LaunchEnvFor, PENDING_STALE_MS, relaunchAgent } from "../src/agents/spawn.ts";
import { AgentStore } from "../src/agents/store.ts";
import type { Agent } from "../src/agents/types.ts";
import { CronStore } from "../src/cron/store.ts";

const root = join(import.meta.dir, "..");
const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
const groups: number[] = [];
afterAll(() => {
  for (const pid of groups) {
    if (!(pid > 0)) continue; // kill(-0) would signal this test's own group
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const PARENT = "imessage:dm:+15550100021";
const MIN = 60_000;
const SESSION = "0f0f0f0f-1111-2222-3333-444444444444";

// A fake `claude` the real runner starts (tests/fixtures/fake-claude-agent.ts).
const fakeBin = tmp("fake-agent-bin-");
writeFileSync(
  join(fakeBin, "claude"),
  `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/fake-claude-agent.ts")}" "$@"\n`,
);
chmodSync(join(fakeBin, "claude"), 0o755);
// No test here may start the real CLI.
const realPath = process.env.PATH;
process.env.PATH = `${fakeBin}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
});
const fakeEnv =
  (extra: Record<string, string>): LaunchEnvFor =>
  () => ({
    ...(process.env as Record<string, string>),
    PATH: `${fakeBin}:${process.env.PATH}`,
    EDMUND_AGENT_MODEL: "claude-test-9",
    ...extra,
  });

const pidUp = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (cond: () => boolean, tries = 400) => {
  for (let i = 0; i < tries && !cond(); i++) await Bun.sleep(20);
  return cond();
};

function fixture() {
  const dataDir = tmp("agents-resume-");
  const store = new AgentStore(dataDir);
  const crons = new CronStore(dataDir);
  const jobs = new JobStore(store);
  const db = (store as unknown as { db: import("bun:sqlite").Database }).db;
  const add = () => {
    const sb = join(dataDir, "sb", "agents", `a${Math.random().toString(36).slice(2)}`);
    mkdirSync(sb, { recursive: true });
    return store.create(
      {
        parentSessionKey: PARENT,
        task: "find three sources",
        teamId: jobs.create({ sessionKey: PARENT, title: "Three sources" }).id,
      },
      { sandboxPath: sb, resultPath: join(sb, "result.md"), logPath: join(sb, "agent.log") },
    );
  };
  /** Backdate a row: the store stamps its own times. */
  const set = (id: string, columns: Record<string, number | string | null>) => {
    for (const [column, value] of Object.entries(columns)) {
      db.query(`UPDATE agents SET ${column}=? WHERE id=?`).run(value, id);
    }
  };
  /** What the parent is woken with, once the daemon has looked. */
  const completions = () => {
    endFinishedJobs(jobs);
    ringNews(jobs, crons, Date.now() + 10 * MIN);
    return crons.listActive(PARENT).filter((j) => isResultEvent(j.systemEvent));
  };
  return { dataDir, store, crons, add, set, completions };
}

/** The real runner, started as the daemon starts it. */
function run(
  f: ReturnType<typeof fixture>,
  a: Agent,
  mode: string,
  extra: Record<string, string> = {},
) {
  const child = spawn("bun", [join(root, "scripts/agent-runner.ts")], {
    detached: true,
    stdio: "ignore",
    env: {
      ...(process.env as Record<string, string>),
      PATH: `${fakeBin}:${process.env.PATH}`,
      FAKE_AGENT_MODE: mode,
      ...extra,
      AGENT_ID: a.id,
      AGENT_SANDBOX: a.sandboxPath,
      AGENT_RESULT: a.resultPath,
      AGENT_LOG: a.logPath,
      EDMUND_DATA_DIR: f.dataDir,
      EDMUND_AGENT_MODEL: "claude-test-9",
    },
  });
  if (child.pid) groups.push(child.pid);
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  // Running, and the CLI's conversation recorded. The runner beats the
  // heartbeat and records the session id while reading the same first line,
  // but as two writes: a read between them saw a heartbeat and no session id
  // (CI on main, 2026-12-05). Wait for the session id itself.
  const started = async () => {
    expect(
      await waitFor(() => {
        const row = f.store.get(a.id);
        return row?.heartbeatAt != null && row.cliSessionId != null;
      }),
    ).toBe(true);
  };
  return { child, exited, started };
}

describe("a run that is cut off is not a run that failed", () => {
  test("the runner records the conversation the CLI opened", async () => {
    const f = fixture();
    const a = f.add();
    const r = run(f, a, "hang");
    await r.started();
    expect(f.store.get(a.id)!.cliSessionId).toBe(SESSION);
    process.kill(-r.child.pid!, "SIGKILL");
  }, 20_000);

  test("a signal nobody settled the row for leaves the run active and marked", async () => {
    const f = fixture();
    const a = f.add();
    const r = run(f, a, "hang");
    await r.started();
    // A shutdown: runner and CLI are signalled together, and no one has
    // settled the row first.
    process.kill(-r.child.pid!, "SIGTERM");
    expect(await r.exited).toBe(143);
    const row = f.store.get(a.id)!;
    expect(row.status).toBe("running");
    expect(row.interruptedAt).not.toBeNull();
    // Nothing told the parent its agent had failed, and no result was written
    // as though it had ended.
    expect(f.completions()).toHaveLength(0);
    expect(existsSync(a.resultPath)).toBe(false);
  }, 20_000);

  test("a runner that breaks settles its run and stops its CLI", async () => {
    const f = fixture();
    const a = f.add();
    // Something nobody catches, in the runner and not in the CLI it starts.
    const breaks = join(tmp("breaks-"), "breaks.ts");
    writeFileSync(
      breaks,
      `if (process.argv[1]?.endsWith("agent-runner.ts"))
         setTimeout(() => { throw new Error("a bug in the runner"); }, 1500);`,
    );
    const r = run(f, a, "hang", { BUN_OPTIONS: `--preload ${breaks}` });
    await r.started();
    expect(await r.exited).toBe(1);
    const row = f.store.get(a.id)!;
    expect(row.status).toBe("failed");
    expect(row.stopReason).toContain("a bug in the runner");
    expect(f.completions()).toHaveLength(1);
  }, 20_000);

  test("the CLI's exit seen first, on a run already marked cut off, settles nothing", async () => {
    const f = fixture();
    const a = f.add();
    const exitFile = join(tmp("exit-file-"), "go");
    const r = run(f, a, "wait-file", { FAKE_EXIT_FILE: exitFile });
    await r.started();
    // What `edmund stop` does before it signals: mark first.
    f.store.markInterrupted(a.id, f.store.get(a.id)!.pid!);
    writeFileSync(exitFile, ""); // the CLI exits 1; the runner gets no signal
    expect(await r.exited).toBe(143);
    expect(f.store.get(a.id)!.status).toBe("running");
    expect(f.completions()).toHaveLength(0);
  }, 20_000);

  test("pausing stops the runner's whole group and leaves every run to be resumed", async () => {
    const f = fixture();
    const a = f.add();
    const r = run(f, a, "hang");
    await r.started();
    const paused = await pauseAgents(f.store, { graceMs: 4_000 });
    expect(paused.map((p) => p.id)).toEqual([a.id]);
    // Reaped by this process, its parent here, before the pid is asked after.
    expect(await r.exited).toBe(143);
    expect(pidUp(r.child.pid!)).toBe(false);
    // The CLI too: nothing of the agent's is still working.
    const left = Bun.spawnSync(["pgrep", "-g", String(r.child.pid)])
      .stdout.toString()
      .trim();
    expect(left).toBe("");
    const row = f.store.get(a.id)!;
    expect(row.status).toBe("running");
    expect(row.interruptedAt).not.toBeNull();
    expect(f.completions()).toHaveLength(0);
  }, 20_000);
});

describe("the next daemon starts a cut-off run again", () => {
  const dead = () => false;

  test("a run whose runner is gone goes back to pending, counted, with its conversation", () => {
    const f = fixture();
    const a = f.add();
    f.store.claimRunning(a.id, 4242);
    f.store.setCliSession(a.id, SESSION);
    f.set(a.id, { spawned_at: Date.now() - 40 * MIN, heartbeat_at: Date.now() - 3 * MIN });
    const launched: Array<[string, string | null]> = [];
    const out = resumeInterruptedAgents({
      store: f.store,
      dataDir: f.dataDir,
      alive: dead,
      launch: (agent, session) => launched.push([agent.id, session]),
    });
    expect(out.resumed.map((r) => r.id)).toEqual([a.id]);
    expect(launched).toEqual([[a.id, SESSION]]);
    const row = f.store.get(a.id)!;
    expect(row.status).toBe("pending");
    expect(row.pid).toBeNull();
    expect(row.resumeCount).toBe(1);
    expect(row.resumedAt).not.toBeNull();
    expect(row.interruptedAt).toBeNull();
    expect(f.completions()).toHaveLength(0); // the parent is not told anything ended
  });

  test("a second pass does not start the same run twice", () => {
    const f = fixture();
    const a = f.add();
    f.store.claimRunning(a.id, 4242);
    const launched: string[] = [];
    const pass = () =>
      resumeInterruptedAgents({
        store: f.store,
        dataDir: f.dataDir,
        alive: dead,
        launch: (agent) => launched.push(agent.id),
      });
    pass();
    pass();
    expect(launched).toEqual([a.id]);
    expect(f.store.get(a.id)!.resumeCount).toBe(1);
  });

  test("a runner that outlived the daemon is left alone, and so is one still coming up", () => {
    const f = fixture();
    const surviving = f.add();
    const comingUp = f.add(); // pending, spawned a moment ago by a session
    f.store.claimRunning(surviving.id, 4242);
    const launched: string[] = [];
    const out = resumeInterruptedAgents({
      store: f.store,
      dataDir: f.dataDir,
      alive: (pid) => pid === 4242,
      launch: (agent) => launched.push(agent.id),
    });
    expect(launched).toEqual([]);
    expect(out.alive).toBe(1);
    expect(f.store.get(surviving.id)!.resumeCount).toBe(0);
    expect(f.store.get(comingUp.id)!.status).toBe("pending");
  });

  test("a pending run nobody ever started is started", () => {
    const f = fixture();
    const a = f.add();
    f.set(a.id, { spawned_at: Date.now() - PENDING_STALE_MS - 5_000 });
    const launched: string[] = [];
    resumeInterruptedAgents({
      store: f.store,
      dataDir: f.dataDir,
      alive: dead,
      launch: (agent) => launched.push(agent.id),
    });
    expect(launched).toEqual([a.id]);
  });

  test("bounded: not a third time, and not a run last heard from a day ago", () => {
    const f = fixture();
    const tooOften = f.add();
    const tooOld = f.add();
    f.store.claimRunning(tooOften.id, 4242);
    f.store.claimRunning(tooOld.id, 4243);
    f.set(tooOften.id, { resume_count: MAX_RESUMES });
    f.set(tooOld.id, {
      spawned_at: Date.now() - RESUME_MAX_AGE_MS - 60 * MIN,
      heartbeat_at: Date.now() - RESUME_MAX_AGE_MS - 5 * MIN,
    });
    const launched: string[] = [];
    const out = resumeInterruptedAgents({
      store: f.store,
      dataDir: f.dataDir,
      alive: dead,
      launch: (agent) => launched.push(agent.id),
    });
    expect(launched).toEqual([]);
    expect(out.gaveUp.map((g) => g.agent.id).sort()).toEqual([tooOften.id, tooOld.id].sort());
    expect(f.store.get(tooOften.id)!.status).toBe("failed");
    expect(f.store.get(tooOften.id)!.stopReason).toContain(`${MAX_RESUMES + 1} times`);
    expect(f.store.get(tooOld.id)!.stopReason).toContain("too long ago");
    // Their parent hears, as it does of any agent that stopped.
    expect(f.completions().length).toBeGreaterThan(0);
  });

  test("a run from before the id was recorded finds its conversation in its log", () => {
    const f = fixture();
    const a = f.add();
    f.store.claimRunning(a.id, 4242);
    writeFileSync(
      a.logPath,
      [
        "2026-11-29T02:39:35.046Z [agent-runner] id=x pid=1 starting",
        `2026-11-29T02:39:36.867Z [stream] {"type":"system","subtype":"init","cwd":"/x","session_id":"aaaaaaaa-0000-0000-0000-000000000001","tools":["Bash"`,
        `2026-11-29T02:39:38.204Z [stream] {"type":"assistant","message":{}}`,
        `2026-11-29T03:39:36.867Z [stream] {"type":"system","subtype":"init","cwd":"/x","session_id":"aaaaaaaa-0000-0000-0000-000000000002","tools":["Bash"`,
      ].join("\n"),
    );
    // The last one: a run that was itself a resume names the conversation again.
    expect(sessionIdFromLog(a.logPath)).toBe("aaaaaaaa-0000-0000-0000-000000000002");
    const launched: Array<string | null> = [];
    resumeInterruptedAgents({
      store: f.store,
      dataDir: f.dataDir,
      alive: dead,
      launch: (_agent, session) => launched.push(session),
    });
    expect(launched).toEqual(["aaaaaaaa-0000-0000-0000-000000000002"]);
  });

  test("a resumed run's limits count from its resume, not from its first start", () => {
    const f = fixture();
    const a = f.add();
    f.store.claimRunning(a.id, 4242);
    // Spawned two hours ago, silent since: both limits passed.
    f.set(a.id, { spawned_at: Date.now() - 120 * MIN, heartbeat_at: Date.now() - 100 * MIN });
    expect(f.store.listStuck(AGENT_LIMITS).map((s) => s.id)).toEqual([a.id]);
    f.store.claimResume(a.id, { pid: 4242 });
    // Pending again, waiting for its runner: not "never started".
    expect(f.store.listStuck(AGENT_LIMITS)).toEqual([]);
    f.store.claimRunning(a.id, 4343);
    expect(f.store.listStuck(AGENT_LIMITS)).toEqual([]);
    expect(reapStuckAgents(f.store, f.dataDir)).toEqual([]);
  });

  test("only from the state that was judged: a runner that came up meanwhile wins", () => {
    const f = fixture();
    const a = f.add();
    f.store.claimRunning(a.id, 4242);
    expect(f.store.claimResume(a.id, { pid: 9999 })).toBeNull(); // not the pid judged gone
    expect(f.store.get(a.id)!.resumeCount).toBe(0);
    f.store.finishIfActive(a.id, "done", 0);
    expect(f.store.claimResume(a.id, { pid: null })).toBeNull(); // settled
  });
});

describe("the runner, started again", () => {
  test("it continues the conversation, is told it was cut off, and adds to its log", async () => {
    const f = fixture();
    const a = f.add();
    // First run: cut off without a word, as by a reboot.
    const first = run(f, a, "hang");
    await first.started();
    process.kill(-first.child.pid!, "SIGKILL");
    await first.exited;
    expect(f.store.get(a.id)!.status).toBe("running");

    const record = join(tmp("record-"), "calls.jsonl");
    const out = resumeInterruptedAgents({
      store: f.store,
      dataDir: f.dataDir,
      launchEnv: fakeEnv({ FAKE_AGENT_MODE: "record", FAKE_RECORD_FILE: record }),
    });
    expect(out.resumed.map((r) => r.id)).toEqual([a.id]);
    expect(await waitFor(() => f.store.get(a.id)?.status === "done")).toBe(true);
    const pid = f.store.get(a.id)!.pid;
    if (pid) groups.push(pid);

    const calls = readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { argv: string[]; told: string })
      .filter((c) => c.told);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv.slice(0, 2)).toEqual(["--resume", SESSION]);
    expect(calls[0]!.told).toContain("you have now been started again");
    expect(calls[0]!.told).not.toContain("find three sources"); // the task is in its system prompt
    expect(readFileSync(a.resultPath, "utf8")).toBe("final: a, b, c");
    expect(await waitFor(() => f.completions().length === 1)).toBe(true);
    const logged = readFileSync(a.logPath, "utf8");
    expect(logged.match(/\[agent-runner\] id=\S+ pid=\d+ starting/g)?.length).toBe(2);
    expect(logged).toContain(`resuming conversation ${SESSION}`);
  }, 30_000);

  test("a conversation that is not there to continue: the task is begun again, and says so", async () => {
    const f = fixture();
    const a = f.add();
    f.store.claimRunning(a.id, 4242);
    f.store.setCliSession(a.id, SESSION);
    const claimed = f.store.claimResume(a.id, { pid: 4242 })!;
    const record = join(tmp("record-"), "calls.jsonl");
    relaunchAgent(
      f.store,
      f.dataDir,
      claimed,
      fakeEnv({ FAKE_AGENT_MODE: "resume-missing", FAKE_RECORD_FILE: record }),
    );
    expect(await waitFor(() => f.store.get(a.id)?.status === "done")).toBe(true);
    const calls = readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { argv: string[]; told: string })
      .filter((c) => c.told);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toContain("--resume");
    expect(calls[1]!.argv).not.toContain("--resume");
    expect(calls[1]!.told).toStartWith("find three sources");
    expect(calls[1]!.told).toContain("cut off by a restart");
    expect(await waitFor(() => f.completions().length === 1)).toBe(true);
  }, 30_000);
});

describe("a runner stopped by hand, with the daemon still up", () => {
  test("is settled as stopped once the daemon has outlived it, and not before", () => {
    const f = fixture();
    const justNow = f.add();
    const awhile = f.add();
    f.store.claimRunning(justNow.id, 4242);
    f.store.claimRunning(awhile.id, 4243);
    f.store.markInterrupted(justNow.id, f.store.get(justNow.id)!.pid!, Date.now() - 20_000);
    f.store.markInterrupted(
      awhile.id,
      f.store.get(awhile.id)!.pid!,
      Date.now() - INTERRUPTED_GRACE_MS - 1_000,
    );
    const settled = settleStoppedByHand({
      store: f.store,
      dataDir: f.dataDir,
      alive: () => false,
    });
    expect(settled).toEqual([awhile.id]);
    expect(f.store.get(awhile.id)!.status).toBe("failed");
    expect(f.store.get(awhile.id)!.stopReason).toBe("stopped by a signal before it finished");
    expect(f.store.get(justNow.id)!.status).toBe("running");
    expect(f.completions()).toHaveLength(1);
  });
});

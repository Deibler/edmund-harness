/**
 * A sub-agent on a Codex model ([claude].agent_model = "gpt-…") is a
 * sub-agent like any other: its report is its final answer, a message from
 * its parent reaches it, and a run that a restart cuts off is carried on.
 *
 * Until 2026-12-18 its thread was thrown away at the end of each run
 * (`--ephemeral`), so the runner had nothing to carry on: a message from the
 * parent was logged "left unheard" and a restart began the task again. Its
 * report was the last thing it wrote, working notes included. The real CLI
 * was put through each case that day (follow-up heard, a run killed
 * mid-command resumed in the same thread); this file holds the runner to it
 * with a stand-in that speaks the CLI's event lines.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore } from "../src/agents/job-store.ts";
import { resumeInterruptedAgents } from "../src/agents/resume.ts";
import type { LaunchEnvFor } from "../src/agents/spawn.ts";
import { AgentStore } from "../src/agents/store.ts";
import type { Agent } from "../src/agents/types.ts";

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
    if (!(pid > 0)) continue;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const PARENT = "imessage:dm:+15550100021";
const THREAD = "019b0000-0000-7000-8000-0000000c0de1";

// A fake `codex` the real runner starts. It reports a version newer than any
// real one, so the runner's "newest compatible CLI" choice lands on it.
const fakeBin = tmp("fake-codex-bin-");
writeFileSync(
  join(fakeBin, "codex"),
  `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/fake-codex-agent.ts")}" "$@"\n`,
);
chmodSync(join(fakeBin, "codex"), 0o755);

const waitFor = async (cond: () => boolean, tries = 500) => {
  for (let i = 0; i < tries && !cond(); i++) await Bun.sleep(20);
  return cond();
};

function fixture() {
  const dataDir = tmp("agents-codex-");
  mkdirSync(join(dataDir, "run"), { recursive: true });
  writeFileSync(join(dataDir, "run", "mcp.json"), JSON.stringify({ mcpServers: {} }));
  const store = new AgentStore(dataDir);
  const jobs = new JobStore(store);
  const record = join(dataDir, "calls.jsonl");
  const sb = join(dataDir, "sb", "agents", "a1");
  mkdirSync(sb, { recursive: true });
  const agent = store.create(
    {
      parentSessionKey: PARENT,
      task: "find three sources",
      teamId: jobs.create({ sessionKey: PARENT, title: "Three sources" }).id,
    },
    { sandboxPath: sb, resultPath: join(sb, "result.md"), logPath: join(sb, "agent.log") },
  );
  const env = (extra: Record<string, string> = {}): Record<string, string> => ({
    ...(process.env as Record<string, string>),
    PATH: `${fakeBin}:${process.env.PATH}`,
    EDMUND_AGENT_MODEL: "gpt-test-9",
    EDMUND_HOST_ACCESS: "full",
    EDMUND_SESSION_TIER: "operator",
    EDMUND_DATA_DIR: dataDir,
    FAKE_RECORD_FILE: record,
    ...extra,
  });
  const calls = () =>
    readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { argv: string[]; told: string });
  return { dataDir, store, jobs, agent, env, calls };
}

/** The real runner, started as the daemon starts it. */
function run(f: ReturnType<typeof fixture>, a: Agent, extra: Record<string, string> = {}) {
  const child = spawn("bun", [join(root, "scripts/agent-runner.ts")], {
    detached: true,
    stdio: "ignore",
    env: {
      ...f.env(extra),
      AGENT_ID: a.id,
      AGENT_SANDBOX: a.sandboxPath,
      AGENT_RESULT: a.resultPath,
      AGENT_LOG: a.logPath,
    },
  });
  if (child.pid) groups.push(child.pid);
  return new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
}

describe("a sub-agent on a Codex model", () => {
  test("its report is its final answer, and its thread is kept and recorded", async () => {
    const f = fixture();
    expect(await run(f, f.agent, { FAKE_CODEX_MODE: "finish" })).toBe(0);
    const row = f.store.get(f.agent.id)!;
    expect(row.status).toBe("done");
    expect(readFileSync(f.agent.resultPath, "utf8")).toBe("the three sources: a, b, c");
    // What a resume, or a message from its parent, will name.
    expect(row.cliSessionId).toBe(THREAD);
    const [call] = f.calls();
    expect(call!.argv[0]).toBe("exec");
    expect(call!.argv).toContain("gpt-test-9");
    // A thread that is thrown away cannot be carried on.
    expect(call!.argv).not.toContain("--ephemeral");
    expect(call!.told).toBe("find three sources");
  }, 30_000);

  test("a working note written after the answer is not the report", async () => {
    const f = fixture();
    expect(await run(f, f.agent, { FAKE_CODEX_MODE: "note-last" })).toBe(0);
    expect(readFileSync(f.agent.resultPath, "utf8")).toBe("the three sources: a, b, c");
  }, 30_000);

  test("a message its parent sends while it works is heard, in the same thread", async () => {
    const f = fixture();
    const exited = run(f, f.agent, { FAKE_CODEX_MODE: "slow-finish", FAKE_CODEX_WAIT_MS: "1500" });
    expect(await waitFor(() => f.store.get(f.agent.id)?.cliSessionId != null)).toBe(true);
    f.jobs.post({
      jobId: f.agent.teamId!,
      author: "edmund",
      kind: "message",
      body: { text: "also check the fourth source" },
    });
    expect(await exited).toBe(0);

    const calls = f.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.argv.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(calls[1]!.argv.at(-2)).toBe(THREAD);
    expect(calls[1]!.told).toContain("also check the fourth source");
    expect(readFileSync(f.agent.resultPath, "utf8")).toBe("carried on: heard the message");
    expect(readFileSync(f.agent.logPath, "utf8")).not.toContain("left unheard");
  }, 30_000);

  test("a run a restart cuts off is carried on in its thread, not begun again", async () => {
    const f = fixture();
    // The first runner is gone without settling anything, as after a reboot.
    const db = (f.store as unknown as { db: import("bun:sqlite").Database }).db;
    expect(f.store.claimRunning(f.agent.id, 2 ** 22 + 1)).toBe(true);
    f.store.setCliSession(f.agent.id, THREAD);
    db.query("UPDATE agents SET heartbeat_at=? WHERE id=?").run(Date.now(), f.agent.id);

    const launchEnv: LaunchEnvFor = () => f.env();
    const out = resumeInterruptedAgents({
      store: f.store,
      dataDir: f.dataDir,
      launchEnv,
      alive: () => false,
    });
    expect(out.resumed.map((r) => r.id)).toEqual([f.agent.id]);
    expect(await waitFor(() => f.store.get(f.agent.id)?.status === "done")).toBe(true);
    const pid = f.store.get(f.agent.id)!.pid;
    if (pid) groups.push(pid);

    const calls = f.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(calls[0]!.argv.at(-2)).toBe(THREAD);
    expect(calls[0]!.told).toContain("you have now been started again");
    expect(readFileSync(f.agent.resultPath, "utf8")).toBe("carried on: told I was cut off");
  }, 30_000);

  test("an answer in words hands nothing in; it is asked once, and then it has failed", async () => {
    const f = fixture();
    expect(await run(f, f.agent, { FAKE_CODEX_MODE: "talk" })).toBe(1);
    expect(f.calls()).toHaveLength(2);
    expect(f.calls()[1]!.told).toContain("without calling finish_work");
    expect(f.store.get(f.agent.id)).toMatchObject({ status: "failed", reportSeq: null });
  }, 30_000);

  test("a model this account cannot use is reported as that, in the CLI's words", async () => {
    const f = fixture();
    expect(await run(f, f.agent, { FAKE_CODEX_MODE: "model404" })).toBe(1);
    const row = f.store.get(f.agent.id)!;
    expect(row.status).toBe("failed");
    const result = row.stopReason!;
    expect(result).toContain("the configured agent model (gpt-test-9) is unavailable");
    expect(result).toContain("not supported when using Codex with a ChatGPT account");
  }, 30_000);
});

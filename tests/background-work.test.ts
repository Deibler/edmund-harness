/**
 * Work that runs in the background, looked after in one place
 * (src/background/, src/agents/capacity.ts): how many agents run at once,
 * what a finished one wakes, and one list of everything.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";
import { DEFAULT_MAX_RUNNING, isWaiting, maxRunningFromEnv } from "../src/agents/capacity.ts";
import { JobStore } from "../src/agents/job-store.ts";
import {
  MERGED_HEAD,
  NEWS_HEAD,
  isResultEvent,
  queueCompletionWakeUp,
} from "../src/agents/messages.ts";
import { AGENT_LIMITS } from "../src/agents/reaper.ts";
import { resumeInterruptedAgents } from "../src/agents/resume.ts";
import { cancelAgent, ownEnv, spawnAgent, spawnHelpers } from "../src/agents/spawn.ts";
import { AgentStore } from "../src/agents/store.ts";
import type { Agent } from "../src/agents/types.ts";
import { BgJobStore } from "../src/background/store.ts";
import { type SweepDeps, settleStuckWork, startWaitingWork } from "../src/background/sweep.ts";
import { wakeForToolJob } from "../src/background/wake-up.ts";
import { listWork, workTotals } from "../src/background/work.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { jobTools } from "../src/mcp/tools/jobs.ts";
import { toolEnv } from "../src/model/mcp-config.ts";

const REPO = join(import.meta.dir, "..");
const root = mkdtempSync(join(tmpdir(), "background-work-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Should a guard here break, what starts is this and never the real CLI.
const bin = join(root, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
const realPath = process.env.PATH;
process.env.PATH = `${bin}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
});

const A = "imessage:dm:+15550108051";
const B = "imessage:dm:+15550108052";
const MIN = 60_000;
let n = 0;
let dataDir: string;
let agents: AgentStore;
let jobs: BgJobStore;
let crons: CronStore;
let launched: string[];
beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  mkdirSync(dataDir, { recursive: true });
  agents = new AgentStore(dataDir);
  jobs = new BgJobStore(dataDir);
  crons = new CronStore(dataDir);
  launched = [];
});

const db = () => (agents as unknown as { db: import("bun:sqlite").Database }).db;
const add = (
  parentSessionKey: string,
  over: { waiting?: boolean; engine?: string } = {},
): Agent => {
  const dir = join(dataDir, "sb", `${Math.random()}`);
  return agents.create(
    { parentSessionKey, task: "find three sources", ...over },
    { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "agent.log") },
  );
};
const sweep = (maxRunning: number): SweepDeps => ({
  agents,
  jobs,
  crons,
  dataDir,
  launchEnv: () => ({}),
  maxRunning,
  launch: (a) => {
    launched.push(a.id);
  },
});
/** Give each its own moment in line: ids made in one millisecond tie. */
const inLineAt = (a: Agent, at: number) =>
  db().query("UPDATE agents SET queued_at=? WHERE id=?").run(at, a.id);

describe("how many agents run at once", () => {
  test("one past the limit is on record and not started, and the model is told so", async () => {
    for (let i = 0; i < DEFAULT_MAX_RUNNING; i++) add(B);
    const sandboxPath = join(dataDir, "sb", "dm");
    mkdirSync(sandboxPath, { recursive: true });
    const agent = spawnAgent(
      agents,
      dataDir,
      sandboxPath,
      { parentSessionKey: A, task: "price the harbour crane" },
      ownEnv,
    );
    expect(isWaiting(agent)).toBe(true);
    expect(agents.get(agent.id)?.pid).toBeNull();

    const config = ConfigSchema.parse({ self: { handles: [] }, allowlist: {}, identity: {} });
    const tools = jobTools({
      config,
      sessionKey: A,
      sandboxPath,
      dataDir,
      bgJobs: jobs,
    } as ToolContext);
    const call = async (name: string, args: object) => {
      const r = await tools.find((t) => t.name === name)!.handler(args);
      return (r.content[0] as { text: string }).text;
    };
    const said = await call("start_job", {
      title: "Barge price",
      they_get: "What the barge would cost",
      helpers: [{ name: "Barge", role: "prices the barge", brief: "Price the barge as well." }],
    });
    expect(said).toContain("start by themselves. Do not start them again.");
    expect(said).toContain("Barge (prices the barge): waiting for a place to run");
    expect(await call("read_job", {})).toContain("waiting for a place to run");
  });

  test("helpers started together are counted together, on one job", () => {
    const sandboxPath = join(dataDir, "sb", "dm");
    mkdirSync(sandboxPath, { recursive: true });
    // No place left to start for real: only the waiting ones are made.
    for (let i = 0; i < DEFAULT_MAX_RUNNING; i++) add(B);
    const job = new JobStore(agents).create({ sessionKey: A, title: "Sources" });
    const helpers = spawnHelpers(
      agents,
      dataDir,
      sandboxPath,
      [
        { parentSessionKey: A, teamId: job.id, name: "Scout", task: "find the sources" },
        { parentSessionKey: A, teamId: job.id, name: "Writer", task: "write up what scout found" },
      ],
      ownEnv,
    );
    expect(helpers.map(isWaiting)).toEqual([true, true]);
    expect(agents.listTeam(job.id).map((a) => a.name)).toEqual(["Scout", "Writer"]);
  });

  test("a free place goes to whoever has fewest running, then to who waited longest", () => {
    add(A);
    add(A);
    const a1 = add(A, { waiting: true });
    const a2 = add(A, { waiting: true });
    const b1 = add(B, { waiting: true });
    inLineAt(a1, 1_000);
    inLineAt(a2, 2_000);
    inLineAt(b1, 3_000);
    expect(startWaitingWork(sweep(2))).toEqual([]);
    expect(startWaitingWork(sweep(3)).map((a) => a.id)).toEqual([b1.id]);
    expect(startWaitingWork(sweep(5)).map((a) => a.id)).toEqual([a1.id, a2.id]);
    expect(launched).toEqual([b1.id, a1.id, a2.id]);
    expect(startWaitingWork(sweep(9))).toEqual([]);
  });

  test("an engine's agent takes no place, and a canceled one never starts", () => {
    add(A, { engine: "grok-cli" });
    const waiting = add(A, { waiting: true });
    const gone = add(A, { waiting: true });
    expect(cancelAgent(agents, gone.id, "no longer needed", "edmund")).toBe(true);
    expect(startWaitingWork(sweep(1)).map((a) => a.id)).toEqual([waiting.id]);
  });

  test("waiting is not being stuck, and its time counts from its start", () => {
    const a = add(A, { waiting: true });
    db()
      .query("UPDATE agents SET spawned_at=? WHERE id=?")
      .run(Date.now() - 300 * MIN, a.id);
    settleStuckWork(sweep(0));
    expect(
      resumeInterruptedAgents({ store: agents, dataDir, launchEnv: () => ({}) }),
    ).toMatchObject({ resumed: [], gaveUp: [] });
    expect(isWaiting(agents.get(a.id)!)).toBe(true);
    startWaitingWork(sweep(1));
    expect(agents.listStuck(AGENT_LIMITS)).toEqual([]);
    expect(Date.now() - agents.get(a.id)!.spawnedAt).toBeLessThan(MIN);
  });

  test("the operator's number reaches the process that starts agents", () => {
    const config = ConfigSchema.parse({
      self: { handles: [] },
      allowlist: {},
      identity: {},
      paths: { data_dir: dataDir },
      claude: { agent_max_running: 3 },
    });
    expect(maxRunningFromEnv(toolEnv(config, A, "/tmp/sb"))).toBe(3);
    expect(maxRunningFromEnv({})).toBe(DEFAULT_MAX_RUNNING);
    expect(maxRunningFromEnv({ EDMUND_AGENT_MAX_RUNNING: "0" })).toBe(DEFAULT_MAX_RUNNING);
  });
});

describe("a finished tool job", () => {
  const job = (id: string, sessionKey = A) =>
    jobs.create({
      id,
      sessionKey,
      sandboxPath: "/tmp/sb",
      toolName: "generate_image",
      argsJson: "{}",
    });
  const wakes = () => crons.listActive(A).filter((j) => isResultEvent(j.systemEvent));

  test("wakes its conversation once, with what to do about it", () => {
    job("bg_1");
    expect(wakeForToolJob(jobs, crons, "bg_1")).toBe(false);
    jobs.finish("bg_1", "done", "/tmp/sb/cat.png", "Saved: /tmp/sb/cat.png", null);
    expect(wakeForToolJob(jobs, crons, "bg_1")).toBe(true);
    expect(wakeForToolJob(jobs, crons, "bg_1")).toBe(false);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]!.systemEvent).toContain('send_attachment("/tmp/sb/cat.png")');
  });

  test("a failure says so, and a refusal's own instructions are not contradicted", () => {
    job("bg_1");
    jobs.finish("bg_1", "failed", null, null, "GENERATION REFUSED: send the top-up link");
    wakeForToolJob(jobs, crons, "bg_1");
    const text = wakes()[0]!.systemEvent;
    expect(text).toContain("FAILED");
    expect(text).toContain("Follow the instructions in the refusal above exactly.");
    expect(text).not.toContain("suggest a retry");
  });

  test("joins an agent's result that is about to be told", () => {
    queueCompletionWakeUp(crons, A, `${NEWS_HEAD}.\n\nthe crane is 40,000`);
    job("bg_1");
    jobs.finish("bg_1", "done", null, "the page's text", null);
    wakeForToolJob(jobs, crons, "bg_1");
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]!.systemEvent).toStartWith(`${MERGED_HEAD} (2).`);
    expect(wakes()[0]!.systemEvent).toContain("the page's text");
    // And the other way round: an agent's result joins a tool job's.
    job("bg_2", B);
    jobs.finish("bg_2", "done", null, "the second page", null);
    wakeForToolJob(jobs, crons, "bg_2");
    queueCompletionWakeUp(crons, B, `${NEWS_HEAD}.\n\nthe barge is 9,000`);
    expect(crons.listActive(B).map((j) => j.systemEvent.slice(0, MERGED_HEAD.length))).toEqual([
      MERGED_HEAD,
    ]);
  });

  test("whose runner died is settled and told by the sweep", () => {
    job("bg_1");
    const raw = (jobs as unknown as { db: import("bun:sqlite").Database }).db;
    raw.query("UPDATE bg_jobs SET created_at=? WHERE id='bg_1'").run(Date.now() - 5 * MIN);
    settleStuckWork(sweep(1));
    expect(jobs.get("bg_1")?.status).toBe("failed");
    expect(wakes()).toHaveLength(1);
  });

  test("is woken for in one place only", () => {
    const writers = [...new Glob("{src,scripts}/**/*.ts").scanSync(REPO)].filter((f) =>
      /Background tool job(?: finished| FAILED)/.test(readFileSync(join(REPO, f), "utf8")),
    );
    expect(writers).toEqual([]);
  });
});

describe("one list of everything", () => {
  test("agents and tool jobs together, newest first, one conversation's or everyone's", () => {
    const a = add(A);
    const w = add(A, { waiting: true });
    add(B);
    jobs.create({
      id: "bg_9",
      sessionKey: `${A}#task:t1`,
      sandboxPath: "/tmp/sb",
      toolName: "generate_video",
      argsJson: "{}",
    });
    const stores = { agents, jobs };
    const mine = listWork(stores, { within: A });
    expect(mine.map((i) => i.id).sort()).toEqual([a.id, w.id, "bg_9"].sort());
    expect(mine.map((i) => i.startedAt)).toEqual(
      mine.map((i) => i.startedAt).sort((x, y) => y - x),
    );
    expect(mine.find((i) => i.id === "bg_9")).toMatchObject({ kind: "tool", state: "running" });
    expect(listWork(stores, { within: A, state: "waiting" }).map((i) => i.id)).toEqual([w.id]);
    expect(workTotals(listWork(stores, { active: true }))).toEqual({ running: 3, waiting: 1 });
    jobs.finish("bg_9", "failed", null, null, "timed out");
    expect(workTotals(listWork(stores, { active: true }))).toEqual({ running: 2, waiting: 1 });
  });
});

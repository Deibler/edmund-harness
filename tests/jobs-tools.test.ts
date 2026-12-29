/**
 * What Edmund can do with a job, and what a helper cannot do at all
 * (src/mcp/tools/jobs.ts, helper.ts, assembleCoreTools).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_RUNNING } from "../src/agents/capacity.ts";
import { postAsHelper } from "../src/agents/channel.ts";
import { Feed } from "../src/agents/feed.ts";
import { JobStore } from "../src/agents/job-store.ts";
import { AgentStore } from "../src/agents/store.ts";
import type { Agent } from "../src/agents/types.ts";
import { BgJobStore } from "../src/background/store.ts";
import { ConfigSchema } from "../src/config/config.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { CONTACT_TIER_EXCLUDED, assembleCoreTools, callTool } from "../src/mcp/server.ts";
import { jobTools } from "../src/mcp/tools/jobs.ts";
import type { SessionTier } from "../src/security/policy.ts";

const root = mkdtempSync(join(tmpdir(), "jobs-tools-"));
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

const A = "imessage:dm:+15550108061";
const B = "imessage:dm:+15550108062";
let n = 0;
let dataDir: string;
let agents: AgentStore;
let jobs: JobStore;
beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  mkdirSync(join(dataDir, "sb"), { recursive: true });
  agents = new AgentStore(dataDir);
  jobs = new JobStore(agents);
  // Every place taken: what a tool starts here waits, and nothing runs.
  for (let i = 0; i < DEFAULT_MAX_RUNNING; i++) agents.claimRunning(row(B, "Busy").id, 0);
});
function row(sessionKey: string, name: string, teamId?: string): Agent {
  const dir = join(dataDir, "sb", "agents", `${name}-${Math.random()}`);
  mkdirSync(dir, { recursive: true });
  return agents.create(
    { parentSessionKey: sessionKey, task: `${name}'s whole brief`, name, teamId },
    { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
  );
}
async function call(name: string, args: object, sessionKey = A) {
  const ctx = {
    sessionKey,
    dataDir,
    sandboxPath: join(dataDir, "sb"),
    bgJobs: new BgJobStore(dataDir),
  } as unknown as ToolContext;
  const res = await callTool(new Map(jobTools(ctx).map((t) => [t.name, t])), name, args);
  return { ok: res.isError !== true, text: (res.content[0] as { text: string }).text };
}
const brief = "Hour by hour for Saturday at the house, and the longest dry stretch.";
const twoHelpers = {
  title: "Saturday's roof",
  they_get: "When to work and what to buy",
  helpers: [
    { name: "Forecast", role: "says which hours are dry", brief },
    { name: "Prices", role: "finds the tarp", brief },
  ],
};
/** A job of A's with two helpers at work. */
function running() {
  const job = jobs.create({ sessionKey: A, title: "Saturday's roof" });
  const [forecast, prices] = ["Forecast", "Prices"].map((name) => {
    const a = row(A, name, job.id);
    agents.claimRunning(a.id, 0);
    return agents.get(a.id)!;
  });
  return { job, forecast: forecast!, prices: prices! };
}

describe("start_job", () => {
  test("puts every helper on one job, named, with its whole brief", async () => {
    const r = await call("start_job", twoHelpers);
    expect(r.ok).toBe(true);
    const [job] = jobs.list({ within: A });
    expect(job).toMatchObject({
      title: "Saturday's roof",
      outcome: "When to work and what to buy",
    });
    expect(r.text).toContain(job!.id);
    expect(agents.listTeam(job!.id)).toMatchObject([
      { name: "Forecast", role: "says which hours are dry", task: brief },
      { name: "Prices" },
    ]);
  });

  test("adds to a job there is, opening it again if it had ended", async () => {
    await call("start_job", twoHelpers);
    const [job] = jobs.list({ within: A });
    jobs.end(job!.id);
    const more = { job: job!.id, helpers: [{ name: "Plan", role: "writes it up", brief }] };
    expect((await call("start_job", more)).ok).toBe(true);
    expect(jobs.list({ within: A })).toHaveLength(1);
    expect(jobs.get(job!.id)!.endedAt).toBeNull();
    // The same name twice would leave nobody to tell apart.
    expect(await call("start_job", more)).toMatchObject({ ok: false });
    expect(agents.listTeam(job!.id)).toHaveLength(3);
  });

  test("says what is missing, and starts nothing", async () => {
    const { title: _, ...untitled } = twoHelpers;
    expect((await call("start_job", untitled)).text).toContain("needs `title`");
    const thin = { ...twoHelpers, helpers: [{ name: "Plan", role: "plans it", brief: "do it" }] };
    expect((await call("start_job", thin)).text).toContain("brief");
    const nine = { ...twoHelpers, helpers: Array(9).fill(twoHelpers.helpers[0]) };
    expect(await call("start_job", nine)).toMatchObject({ ok: false });
    expect(jobs.list({ within: A })).toEqual([]);
  });
});

describe("post_to_job", () => {
  test("an answer goes to whoever asked", async () => {
    const { job, forecast, prices } = running();
    postAsHelper(jobs, forecast, {
      kind: "question",
      body: { question: "Which house?", best_guess: "The lake one" },
    });
    const asked = jobs.posts(job.id)[0]!.seq;
    const r = await call("post_to_job", { job: job.id, text: "The town one", reply_to: asked });
    expect(r.text).toContain("to Forecast");
    expect(new Feed(jobs, job.id, forecast.id).next()?.text).toContain("The town one");
    expect(new Feed(jobs, job.id, prices.id).next()).toBeNull();
  });

  test("the person's word is recorded as theirs, and only he can record one", async () => {
    const { job, prices } = running();
    await call("post_to_job", { job: job.id, text: "Under fifty dollars", decision: "theirs" });
    expect(jobs.posts(job.id)).toMatchObject([
      { author: "edmund", kind: "decision", body: { text: "Under fifty dollars", from: "person" } },
    ]);
    expect(new Feed(jobs, job.id, prices.id).next()?.text).toContain("the person's decision");
  });

  test("says when nobody will hear it", async () => {
    const { job, prices } = running();
    agents.finishIfActive(prices.id, "done", 0);
    const r = await call("post_to_job", { job: job.id, text: "one more thing", to: "Prices" });
    expect(r.text).toContain("will not hear");
  });
});

test("mark_wrong: kept, crossed out, and the helpers are told", async () => {
  const { job, forecast, prices } = running();
  postAsHelper(jobs, forecast, {
    kind: "finding",
    body: { topic: "rain", evidence: "0%", source: "a page", conclusion: "It never rains" },
  });
  const seq = jobs.posts(job.id)[0]!.seq;
  await call("mark_wrong", { post: seq, why: "that is last week's page" });
  expect(jobs.getPost(seq)!.wrong?.why).toBe("that is last week's page");
  expect(new Feed(jobs, job.id, prices.id).next()?.text).toContain("does not count");
  // He crossed it out himself, so it no longer comes to him as news.
  expect((await call("read_job", { job: job.id })).text).toContain("Marked wrong by Edmund");
});

test("stop_job: one helper, or all of them with what was on its way", async () => {
  const { job, forecast, prices } = running();
  await call("stop_job", { job: job.id, helper: "prices", why: "he has a tarp" });
  expect(agents.get(prices.id)!.status).toBe("canceled");
  expect(agents.get(forecast.id)!.status).toBe("running");
  postAsHelper(jobs, forecast, {
    kind: "finding",
    body: { topic: "rain", evidence: "80%", source: "a page", conclusion: "Dry until one" },
  });
  const r = await call("stop_job", { job: job.id, why: "never mind" });
  expect(r.text).toContain("Dry until one");
  expect(agents.get(forecast.id)!.status).toBe("canceled");
  expect(jobs.get(job.id)).toMatchObject({ stoppedBy: "edmund" });
  expect(jobs.unheard()).toEqual([]);
});

test("read_job: one job, one helper with its brief, or everything", async () => {
  const { job, prices } = running();
  postAsHelper(jobs, prices, {
    kind: "done",
    body: { result: "x".repeat(2_000), files: [], unchecked: "Nothing" },
  });
  expect((await call("read_job", {})).text).toContain("Saturday's roof");
  expect((await call("read_job", { job: job.id })).text).not.toContain("x".repeat(2_000));
  // Shown only its start: it is still to come to him in full.
  expect(jobs.unheard().map((u) => u.post.kind)).toEqual(["done"]);
  const one = await call("read_job", { job: job.id, helper: "Prices" });
  expect(one.text).toContain("Prices's whole brief");
  expect(one.text).toContain("x".repeat(2_000));
  expect(jobs.unheard()).toEqual([]);
});

test("another conversation's job is as if it were not there", async () => {
  const { job, prices } = running();
  const post = jobs.post({
    jobId: job.id,
    author: "edmund",
    kind: "message",
    body: { text: "secret" },
  });
  for (const [name, args] of [
    ["read_job", { job: job.id }],
    ["post_to_job", { job: job.id, text: "hello" }],
    ["stop_job", { job: job.id, why: "because" }],
    ["mark_wrong", { post: post.seq, why: "because" }],
    ["start_job", { job: job.id, helpers: twoHelpers.helpers }],
  ] as const) {
    const r = await call(name, args, B);
    expect(`${name}: ${r.ok}`).toBe(`${name}: false`);
    expect(r.text).not.toContain("secret");
  }
  expect(agents.get(prices.id)!.status).toBe("running");
  expect((await call("read_job", {}, B)).text).not.toContain("Saturday");
});

describe("a helper's tools", () => {
  const ctx = (sessionKey: string, sessionTier: SessionTier = "operator") => {
    const config = ConfigSchema.parse({ self: { handles: [] }, allowlist: {}, identity: {} });
    config.paths.data_dir = dataDir;
    return {
      config,
      sessionKey,
      chatGuids: [],
      sandboxPath: dataDir,
      dataDir,
      guestTier: null,
      sessionTier,
    } as unknown as ToolContext;
  };
  const names = (key: string, tier?: SessionTier) =>
    assembleCoreTools(ctx(key, tier))
      .map((t) => t.name)
      .sort();

  // The whole list. A tool added to Edmund's is not a helper's until it is
  // named in HELPER_TOOLS, and then this says so.
  test("are these and no others", () => {
    expect(names("agent:agent_1")).toEqual(
      [
        "analyze_video",
        "ask_question",
        "blind_check",
        "check_bg_job",
        "claim_part",
        "finish_work",
        "generate_audio",
        "generate_image",
        "generate_video",
        "get_message",
        "get_thread_context",
        "list_attachments",
        "list_audio_models",
        "list_image_models",
        "list_skills",
        "list_video_models",
        "memory_search",
        "post_finding",
        "post_update",
        "read_channel",
        "read_skill",
        "report_blocked",
        "search_history",
        "semantic_search",
        "transcribe_audio",
        "web_fetch",
        "web_search",
      ].sort(),
    );
  });

  test("are never more than its conversation has", () => {
    const helper = names("agent:agent_1", "contact");
    for (const n of CONTACT_TIER_EXCLUDED) expect(helper).not.toContain(n);
    const own = new Set(names(A, "contact"));
    const extra = helper.filter((n) => !own.has(n));
    expect(extra).toEqual([
      "ask_question",
      "claim_part",
      "finish_work",
      "post_finding",
      "post_update",
      "read_channel",
      "report_blocked",
    ]);
  });

  test("one of Edmund's, asked for by name, is refused with what to do instead", async () => {
    const tools = new Map(assembleCoreTools(ctx("agent:agent_1")).map((t) => [t.name, t]));
    for (const name of ["send_message", "message_contact", "schedule_reminder", "start_job"]) {
      const r = await callTool(tools, name, {});
      expect(r.isError).toBe(true);
      expect((r.content[0] as { text: string }).text).toContain(`a helper has no ${name}`);
    }
  });
});

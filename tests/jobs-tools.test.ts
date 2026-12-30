/**
 * What Edmund can do with a job, and what a helper cannot do at all
 * (src/mcp/tools/jobs.ts, helper.ts, assembleCoreTools).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_RUNNING, isWaiting } from "../src/agents/capacity.ts";
import { postAsHelper } from "../src/agents/channel.ts";
import { readCopy } from "../src/agents/copy.ts";
import { Feed } from "../src/agents/feed.ts";
import { JobStore } from "../src/agents/job-store.ts";
import { AgentStore } from "../src/agents/store.ts";
import type { Agent } from "../src/agents/types.ts";
import { BgJobStore } from "../src/background/store.ts";
import { noteWorker } from "../src/claude/worker-file.ts";
import { ConfigSchema } from "../src/config/config.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { CONTACT_TIER_EXCLUDED, assembleCoreTools, callTool } from "../src/mcp/server.ts";
import { jobTools } from "../src/mcp/tools/jobs.ts";
import { type SessionTier, disallowedBuiltinTools } from "../src/security/policy.ts";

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
    config: ConfigSchema.parse({ self: { handles: [] }, allowlist: {}, identity: {} }),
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

  test("one that has finished takes its work up again, and the job with it", async () => {
    const { job, forecast, prices } = running();
    for (const a of [forecast, prices]) agents.finishIfActive(a.id, "done", 0);
    jobs.end(job.id);
    // Said to everyone it starts nobody: that has to be meant.
    const all = await call("post_to_job", { job: job.id, text: "well done" });
    expect(all.text).toContain("nobody hears this");
    expect(jobs.get(job.id)!.endedAt).not.toBeNull();
    const r = await call("post_to_job", { job: job.id, text: "and the other shop", to: "Prices" });
    expect(r.text).toContain("takes its work up again");
    expect(agents.get(prices.id)).toMatchObject({ status: "pending", finishedAt: null });
    expect(isWaiting(agents.get(prices.id)!)).toBe(true);
    expect(agents.get(forecast.id)!.status).toBe("done");
    expect(jobs.get(job.id)!.endedAt).toBeNull();
  });

  test("an engine's agent is not started again from here, and he is told so", async () => {
    const { job } = running();
    const dir = join(dataDir, "sb", "agents", "drawn");
    mkdirSync(dir, { recursive: true });
    const drawn = agents.create(
      { parentSessionKey: A, task: "t", name: "Drawing", teamId: job.id, engine: "grok-cli" },
      { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
    );
    agents.claimRunning(drawn.id, 0);
    agents.finishIfActive(drawn.id, "done", 0);
    const r = await call("post_to_job", { job: job.id, text: "make it blue", to: "Drawing" });
    expect(r.text).toContain("will not hear");
    const again = {
      job: job.id,
      helper: "Drawing",
      task: "Draw the whole thing in blue",
      why: "x y",
    };
    expect(await call("redirect_helper", again)).toMatchObject({ ok: false });
    expect(agents.get(drawn.id)).toMatchObject({ status: "done", task: "t" });
  });
});

describe("redirect_helper", () => {
  const task = "Only the two shops in town, and only tarps over twenty feet.";
  const to = (job: string, helper: string) => ({ job, helper, task, why: "he has no car" });

  test("one at work is stopped for it, and only it is", async () => {
    const { job, forecast, prices } = running();
    postAsHelper(jobs, prices, {
      kind: "done",
      body: { result: "three shops", files: [], unchecked: "Nothing" },
    });
    expect((await call("redirect_helper", to(job.id, "Prices"))).ok).toBe(true);
    // What it handed in was for the task before, so it has to hand in again.
    expect(agents.get(prices.id)).toMatchObject({ task, status: "running", reportSeq: null });
    const heard = new Feed(jobs, job.id, prices.id).next();
    expect(heard).toMatchObject({ urgent: true });
    expect(heard!.text).toContain(task);
    expect(heard!.text).toContain("he has no car");
    expect(new Feed(jobs, job.id, forecast.id).next({ after: 1 })).toBeNull();
    // The task it had stays on record.
    expect(jobs.posts(job.id).at(-1)).toMatchObject({ body: { was: "Prices's whole brief" } });
  });

  test("one that had finished is started again on it; one in line starts on it", async () => {
    const { job, prices } = running();
    agents.finishIfActive(prices.id, "failed", 1, "the site was down");
    expect((await call("redirect_helper", to(job.id, "Prices"))).text).toContain(
      "goes on with this",
    );
    expect(agents.get(prices.id)).toMatchObject({ status: "pending", stopReason: null, task });
    expect((await call("redirect_helper", to(job.id, "Prices"))).text).toContain("had not started");
  });
});

describe("what is to happen by itself", () => {
  const plan = (starts_when: object) => ({
    name: "Plan",
    role: "writes it up",
    brief,
    starts_when,
  });
  const three = (starts_when: object, triggers: object[] = []) => ({
    ...twoHelpers,
    helpers: [...twoHelpers.helpers, plan(starts_when)],
    triggers,
  });

  test("a helper can be held back until another has finished", async () => {
    const r = await call("start_job", three({ when: "finishes", who: "forecast" }));
    expect(r.text).toContain("Plan (writes it up): not started yet, starts when Forecast finishes");
    const [job] = jobs.list({ within: A });
    const [forecast, , held] = agents.listTeam(job!.id);
    expect(held).toMatchObject({ name: "Plan", status: "pending" });
    expect(held!.heldAt).not.toBeNull();
    expect(jobs.triggers(job!.id)).toMatchObject([
      { when: "finishes", who: forecast!.id, action: "start", to: held!.id, over: false },
    ]);
  });

  test("what cannot happen is refused before anything starts", async () => {
    const refused: Array<[object, string]> = [
      [three({ when: "finishes", who: "Nobody" }), "no helper called"],
      [three({ when: "finishes", who: "Plan" }), "cannot wait for itself"],
      [three({ when: "all_done", who: "Prices" }), "leave `who` out"],
      [three({ when: "all_done" }, [{ when: "fails", do: "message" }]), "needs its `text`"],
      [
        three({ when: "all_done" }, [{ when: "goes_quiet", minutes: 40, do: "wake_me" }]),
        "14 at most",
      ],
      [{ ...three({ when: "posts_finding", topic: "rain" }), topics: ["prices"] }, "not one of"],
      [{ ...twoHelpers, helpers: [plan({ when: "all_done" })] }, "none would ever start"],
    ];
    for (const [args, why] of refused) {
      const r = await call("start_job", args);
      expect(r).toMatchObject({ ok: false });
      expect(r.text).toContain(why);
    }
    expect(jobs.list({ within: A })).toEqual([]);
  });

  test("a copy of him needs a conversation on Claude Code to copy", async () => {
    const [first, second] = twoHelpers.helpers;
    const args = { ...twoHelpers, helpers: [{ ...first, copy_of_me: true }, second] };
    expect(await call("start_job", args)).toMatchObject({ ok: false });
    expect(jobs.list({ within: A })).toEqual([]);
    process.env.EDMUND_HOST_ACCESS = "full";
    const argv = ["--disallowedTools", disallowedBuiltinTools("full", false), "--resume", "s-1"];
    const env = noteWorker(argv, {}, join(dataDir, "sb"));
    process.env.EDMUND_WORKER = env.EDMUND_WORKER;
    try {
      expect((await call("start_job", args)).ok).toBe(true);
    } finally {
      // biome-ignore lint/performance/noDelete: unset is not the string "undefined"
      delete process.env.EDMUND_WORKER;
      // biome-ignore lint/performance/noDelete: as above
      delete process.env.EDMUND_HOST_ACCESS;
    }
    const [copied, plain] = agents.listTeam(jobs.list({ within: A })[0]!.id);
    expect([copied!.copy, plain!.copy]).toEqual([true, false]);
    expect(readCopy(copied!.sandboxPath)).toMatchObject({ session: "s-1", argv });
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

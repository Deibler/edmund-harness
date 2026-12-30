/**
 * A job's channel: what may be posted, who hears it, and what a post changes
 * (src/agents/channel.ts, feed.ts). Everything goes through the helpers' real
 * tools, as it does when a helper calls them.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CIRCLING_AFTER, CLAIM_QUIET_MS, MAX_POSTS, claimPart } from "../src/agents/channel.ts";
import { Feed } from "../src/agents/feed.ts";
import { firstPrompt } from "../src/agents/helper-prompt.ts";
import { JobStore } from "../src/agents/job-store.ts";
import type { Job } from "../src/agents/job-types.ts";
import { AgentStore } from "../src/agents/store.ts";
import type { Agent } from "../src/agents/types.ts";
import { helperTools } from "../src/mcp/tools/helper.ts";

const root = mkdtempSync(join(tmpdir(), "jobs-channel-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const A = "imessage:dm:+15550108061";

let n = 0;
let dataDir: string;
let agents: AgentStore;
let jobs: JobStore;
let job: Job;
beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  agents = new AgentStore(dataDir);
  jobs = new JobStore(agents);
  job = jobs.create({ sessionKey: A, title: "Saturday's roof", outcome: "A plan" });
});

function helper(name: string, over: Partial<Job> = {}): Agent {
  const dir = join(dataDir, "sb", "agents", name);
  mkdirSync(dir, { recursive: true });
  const a = agents.create(
    { parentSessionKey: A, task: `${name}'s part`, name, teamId: over.id ?? job.id },
    { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
  );
  agents.claimRunning(a.id, 0);
  agents.heartbeat(a.id);
  return agents.get(a.id)!;
}
/** Call a helper's tool as the server does: checked against its schema first. */
async function call(who: Agent, name: string, args: object) {
  const tools = helperTools({
    sessionKey: `agent:${who.id}`,
    dataDir,
    sandboxPath: who.sandboxPath,
  });
  const tool = tools.find((t) => t.name === name)!;
  const res = await tool.handler(tool.inputSchema.parse(args));
  return { ok: res.isError !== true, text: (res.content[0] as { text: string }).text };
}
const finding = (conclusion: string, topic = "weather") => ({
  topic,
  evidence: "80% chance of rain 13:00 to 17:00",
  source: "https://weather.example.com/hourly",
  conclusion,
});
const feed = (who: Agent) => new Feed(jobs, job.id, who.id);

describe("a post", () => {
  test("a finding keeps what was seen, where, and what was made of it apart", async () => {
    const a = helper("Forecast");
    expect((await call(a, "post_finding", finding("Work in the morning"))).ok).toBe(true);
    expect(jobs.posts(job.id)).toMatchObject([
      { author: a.id, kind: "finding", body: finding("Work in the morning") },
    ]);
    const tool = helperTools({ sessionKey: `agent:${a.id}`, dataDir, sandboxPath: "/" }).find(
      (t) => t.name === "post_finding",
    )!;
    const { evidence: _, ...without } = finding("No evidence");
    expect(() => tool.inputSchema.parse(without)).toThrow("evidence");
  });

  test("reaches the others and not its author; one to a helper reaches only that one", async () => {
    const [a, b, c] = [helper("Forecast"), helper("Prices"), helper("Plan")];
    await call(a!, "post_finding", finding("Work in the morning"));
    await call(a!, "post_update", { text: "Check the tarp price", to: "prices" });
    expect(feed(a!).next()).toBeNull();
    expect(feed(b!).next()?.text).toContain("Check the tarp price");
    expect(feed(c!).next()?.text).toContain("Work in the morning");
    expect(feed(c!).next()?.text).not.toContain("Check the tarp price");
  });

  test("is unread until it was taken, and read once", async () => {
    const [a, b] = [helper("Forecast"), helper("Prices")];
    await call(a!, "post_finding", finding("Work in the morning"));
    const first = feed(b!).next()!;
    // Cut off before it took it: shown again.
    expect(feed(b!).next()).toEqual(first);
    feed(b!).seen(first.upTo);
    expect(feed(b!).next()).toBeNull();
    // A late word that an older one was taken does not bring it back.
    feed(b!).seen(first.upTo - 1);
    expect(feed(b!).next()).toBeNull();
  });

  test("a question goes to Edmund and disturbs nobody else", async () => {
    const [a, b] = [helper("Forecast"), helper("Prices")];
    const asked = await call(a!, "ask_question", {
      question: "Morning or evening?",
      best_guess: "Morning",
    });
    expect(asked.text).toContain("Go on with your best guess");
    expect(feed(b!).next()).toBeNull();
    expect(jobs.unheard().map((u) => u.post.kind)).toEqual(["question"]);
  });

  test("on a name nobody has, or a topic the job does not have, says what there is", async () => {
    const a = helper("Forecast");
    helper("Prices");
    jobs.addTopics(job.id, ["weather", "prices"]);
    const lost = await call(a, "post_update", { text: "hello there", to: "Pricing" });
    expect(lost).toMatchObject({ ok: false });
    expect(lost.text).toContain("Prices");
    const off = await call(a, "post_finding", finding("x marks it", "wether"));
    expect(off).toEqual({ ok: false, text: "topic must be one of: weather, prices" });
    // One spelling of a topic is kept, whatever the case.
    await call(a, "post_finding", finding("It rains at one", "Weather"));
    expect(jobs.posts(job.id)).toMatchObject([{ body: { topic: "weather" } }]);
  });
});

describe("the bounds are in the code", () => {
  test("a helper has so many posts, and can still say it is stuck and hand in", async () => {
    const a = helper("Forecast");
    for (let i = 0; i < MAX_POSTS; i++) {
      expect((await call(a, "post_finding", finding(`finding number ${i}`))).ok).toBe(true);
    }
    expect((await call(a, "post_finding", finding("one more"))).text).toContain("finish_work");
    expect(jobs.posts(job.id)).toHaveLength(MAX_POSTS);
    expect(
      (await call(a, "report_blocked", { problem: "no more posts", need: "nothing" })).ok,
    ).toBe(true);
    expect(
      (await call(a, "finish_work", { result: "what I have", files: [], unchecked: "Nothing" })).ok,
    ).toBe(true);
  });

  test("talk that goes in circles is stopped, Edmund is told once, a finding frees it", async () => {
    const [a, b] = [helper("Forecast"), helper("Prices")];
    for (let i = 0; i < CIRCLING_AFTER; i++) {
      const who = i % 2 ? a! : b!;
      expect((await call(who, "post_update", { text: `thinking about it ${i}` })).ok).toBe(true);
    }
    for (const who of [a!, b!]) {
      const refused = await call(who, "post_update", { text: "still thinking" });
      expect(refused.text).toContain("brought nothing new");
    }
    expect(jobs.posts(job.id, { kinds: ["circling"] })).toHaveLength(1);
    expect((await call(a!, "post_finding", finding("something new"))).ok).toBe(true);
    expect((await call(b!, "post_update", { text: "that helps me" })).ok).toBe(true);
  });

  test("the same finding is not posted twice", async () => {
    const [a, b] = [helper("Forecast"), helper("Prices")];
    await call(a!, "post_finding", finding("Work in the morning"));
    expect(await call(b!, "post_finding", finding("Work in the morning"))).toMatchObject({
      ok: false,
    });
    expect(jobs.posts(job.id)).toHaveLength(1);
  });
});

describe("a part", () => {
  test("goes to whoever asked first, however the second spells it", async () => {
    const [a, b] = [helper("Forecast"), helper("Prices")];
    expect((await call(a!, "claim_part", { part: "The roof" })).text).toContain("it is yours");
    const second = await call(b!, "claim_part", { part: " the  ROOF" });
    expect(second.text).toContain("Forecast has that");
    expect(jobs.claims(job.id)).toMatchObject([{ agentId: a!.id }]);
  });

  test("is free again when its holder goes quiet or stops, and not when it is done", async () => {
    const [a, b, c] = [helper("Forecast"), helper("Prices"), helper("Plan")];
    claimPart(jobs, a!, "the roof");
    const later = Date.now() + CLAIM_QUIET_MS + 1_000;
    expect(claimPart(jobs, b!, "the roof", Date.now())).toMatchObject({ won: false });
    expect(claimPart(jobs, b!, "the roof", later)).toMatchObject({
      won: true,
      from: { agentId: a!.id },
    });
    agents.finishIfActive(b!.id, "failed", 1, "it broke");
    expect(claimPart(jobs, c!, "the roof")).toMatchObject({ won: true });
    agents.finishIfActive(c!.id, "done", 0);
    expect(claimPart(jobs, a!, "the roof", later)).toMatchObject({ won: false, done: true });
  });
});

describe("handing work in", () => {
  test("names files that are there, or is told which are not", async () => {
    const a = helper("Plan");
    writeFileSync(join(a.sandboxPath, "plan.pdf"), "x");
    const work = { result: "the plan is made", unchecked: "Nothing" };
    const wrong = await call(a, "finish_work", { ...work, files: ["plan.pdf", "list.pdf"] });
    expect(wrong.ok).toBe(false);
    expect(wrong.text).toContain(join(a.sandboxPath, "list.pdf"));
    expect(wrong.text).not.toContain("plan.pdf");
    expect(agents.get(a.id)!.reportSeq).toBeNull();
    await call(a, "finish_work", { ...work, files: ["plan.pdf"] });
    const report = jobs.getPost(agents.get(a.id)!.reportSeq!)!;
    expect(report).toMatchObject({
      kind: "done",
      body: { files: [join(a.sandboxPath, "plan.pdf")] },
    });
  });

  test("a helper that starts late is told what was found, decided and taken", async () => {
    const a = helper("Forecast");
    await call(a, "post_finding", finding("Work in the morning"));
    await call(a, "post_finding", finding("It never rains"));
    await call(a, "claim_part", { part: "the hourly forecast" });
    jobs.markWrong(jobs.posts(job.id)[1]!.seq, "it does");
    jobs.post({
      jobId: job.id,
      author: "edmund",
      kind: "decision",
      body: { text: "Saturday at nine", from: "person" },
    });
    const told = firstPrompt(jobs, helper("Plan"), job);
    expect(told).toStartWith("Plan's part");
    expect(told).toContain("Work in the morning");
    expect(told).toContain("passing on the person's decision: Saturday at nine");
    expect(told).toContain("the hourly forecast: Forecast");
    expect(told).not.toContain("It never rains");
  });
});

test("a helper reads its own job's channel and no other", async () => {
  const other = jobs.create({ sessionKey: A, title: "Something else" });
  const stranger = helper("Stranger", { id: other.id });
  await call(stranger, "post_finding", finding("a secret of the other job"));
  const seq = jobs.posts(other.id)[0]!.seq;
  const a = helper("Forecast");
  expect((await call(a, "read_channel", {})).text).toBe("nothing yet");
  expect((await call(a, "read_channel", { post: seq })).ok).toBe(false);
  expect((await call(a, "post_update", { text: "hello there", to: "Stranger" })).ok).toBe(false);
});

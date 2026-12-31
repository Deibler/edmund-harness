/** A job on the website: who sees what of it, and what can be done from there (dashboard/server/chat/jobs.ts). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentPage,
  AgentRecord,
  JobPage,
  JobRead,
  StartData,
} from "../dashboard/server/chat/types.ts";
import { statusOf } from "../dashboard/user-web/src/chat/tasks/words.ts";
import { postAsHelper } from "../src/agents/channel.ts";
import { redirectHelper, tellHelper } from "../src/agents/direct.ts";
import { JobStore } from "../src/agents/job-store.ts";
import type { NewTrigger } from "../src/agents/job-types.ts";
import { CHANNEL_TOOLS, agentRecorder } from "../src/agents/record.ts";
import type { Agent } from "../src/agents/types.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { helperTools } from "../src/mcp/tools/helper.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, keyOf } from "./helpers/chat-world.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const ROBIN = PEOPLE.operator.handle;
const SAM = PEOPLE.friend.handle;

let site: ChatSite;
let jobs: JobStore;
let robin: string;
let sam: string;
beforeEach(() => {
  site = new ChatSite();
  jobs = new JobStore(site.world.deps.agents);
  robin = site.world.signIn(ROBIN).cookie;
  sam = site.world.signIn(SAM).cookie;
});
afterEach(() => site.close());

const START: Omit<NewTrigger, "who" | "to"> = {
  when: "finishes",
  topic: null,
  minutes: null,
  action: "start",
  text: null,
  everyTime: false,
};

/** Three on one job: one at work, one done, and one that waits for the first. */
function roof(handle: string) {
  const job = jobs.create({
    sessionKey: keyOf(handle),
    title: "Saturday's roof",
    outcome: "When to work and what to buy",
  });
  const [forecast, prices, plan] = ["Forecast", "Prices", "Plan"].map((name) =>
    helper(handle, job.id, name),
  ) as [Agent, Agent, Agent];
  jobs.addTrigger(job.id, { ...START, who: forecast.id, to: plan.id }, 0);
  return { id: job.id, forecast, prices, plan };
}

function helper(handle: string, teamId: string, name: string): Agent {
  const { agents } = site.world.deps;
  const folder = join(site.world.dir, "sandbox", `chat-${handle}`, "agents", name);
  mkdirSync(folder, { recursive: true });
  const made = agents.create(
    {
      parentSessionKey: keyOf(handle),
      teamId,
      name,
      title: `Saturday's roof: ${name}`,
      role: `Secret role of ${name}`,
      task: `Secret brief for ${name}`,
      held: name === "Plan",
    },
    { sandboxPath: folder, resultPath: join(folder, "result.md"), logPath: join(folder, "log") },
  );
  if (name !== "Plan") agents.claimRunning(made.id, 0);
  return agents.get(made.id)!;
}

function finish(a: Agent, result: string, files: string[] = []) {
  const said = postAsHelper(jobs, a, {
    kind: "done",
    body: { result, files, unchecked: "Sunday" },
  });
  site.world.deps.agents.finishIfActive(a.id, "done", 0);
  return said;
}

const look = async (id: string, cookie: string): Promise<JobPage> =>
  (await site.json<JobRead>(`/api/jobs/${id}`, cookie)).job!;
const texts = (page: JobPage) => page.lines.map((l) => l.text);
const ask = (path: string, cookie: string, json: unknown) => site.ask(path, { cookie, json });

describe("a job's page", () => {
  test("shows the operator who is on it, what each waits for, and what they said", async () => {
    const { id, forecast, prices, plan } = roof(ROBIN);
    site.world.deps.agents.setStatusLine(prices.id, "Asking the third store");
    postAsHelper(jobs, forecast, {
      kind: "finding",
      body: { topic: "weather", evidence: "NWS says 4 PM", source: "NWS", conclusion: "Rain at 4" },
    });
    postAsHelper(jobs, prices, {
      kind: "question",
      body: { question: "Rent the ladder?", best_guess: "Yes" },
    });
    const page = await look(id, robin);
    expect(page).toMatchObject({
      title: "Saturday's roof",
      outcome: "When to work and what to buy",
      status: "running",
      full: true,
    });
    expect(page.helpers.map((h) => [h.name, h.state, h.doing, h.startsWhen])).toEqual([
      ["Forecast", "working", "Getting started", null],
      ["Prices", "asking", "Asking the third store", null],
      ["Plan", "held", null, "Forecast finishes"],
    ]);
    expect(page.helpers[2]!.startsAfter).toBe(forecast.id);
    expect(page.lines.map((l) => [l.kind, l.from, l.text, l.more, l.unanswered])).toEqual([
      ["event", null, "Edmund started Forecast and Prices", null, false],
      ["finding", forecast.id, "Rain at 4", "NWS says 4 PM", false],
      ["question", prices.id, "Rent the ladder?", "Yes", true],
    ]);
    expect(page.triggers).toEqual([
      { starts: plan.id, text: "When Forecast finishes, Plan starts", state: "set" },
    ]);
    expect(plan.heldAt).not.toBeNull();
  });

  test("shows anyone else who started and who finished, and nothing that was said", async () => {
    const { id, forecast, prices, plan } = roof(SAM);
    site.world.deps.agents.setStatusLine(prices.id, "Secret status");
    const finding = postAsHelper(jobs, forecast, {
      kind: "finding",
      body: { topic: "secret t", evidence: "secret e", source: "secret s", conclusion: "secret c" },
    });
    jobs.markWrong(finding.ok ? finding.post.seq : 0, "secret why");
    postAsHelper(jobs, prices, {
      kind: "question",
      body: { question: "secret q?", best_guess: "secret g" },
    });
    tellHelper(jobs, { jobId: id, to: prices, text: "secret answer" });
    redirectHelper(jobs, prices, "secret task", "secret reason");
    const wake = { ...START, who: null, to: null, action: "wake" as const, text: "secret note" };
    jobs.addTrigger(id, { ...wake, when: "posts_finding", topic: "secret topic" }, 0);
    jobs.post({
      jobId: id,
      author: "harness",
      kind: "trigger",
      body: { because: "Secret because", action: "start", helper: plan.id, note: null },
    });
    const early = await look(id, sam);
    finish(forecast, "secret result");
    site.world.deps.agents.finishIfActive(prices.id, "failed", 1, "secret failure");
    const page = await look(id, sam);
    for (const p of [early, page]) {
      expect(JSON.stringify(p).toLowerCase()).not.toContain("secret");
      // What starts a helper is how the team stands. What else he set is his own.
      expect(p.triggers.map((t) => t.starts)).toEqual([plan.id]);
    }
    expect(early.helpers[1]).toMatchObject({ state: "working", doing: "Getting started" });
    expect(page.full).toBe(false);
    expect(page.results).toEqual([]);
    expect(page.helpers.map((h) => [h.name, h.state])).toEqual([
      ["Forecast", "done"],
      ["Prices", "failed"],
      ["Plan", "held"],
    ]);
    expect(texts(page)).toEqual([
      "Edmund started Forecast and Prices",
      "Plan started",
      "Forecast finished",
      "Prices did not finish",
    ]);
    // The same job, were it the operator's, has all of it.
    const mine = roof(ROBIN);
    finish(mine.forecast, "secret result");
    expect(JSON.stringify(await look(mine.id, robin))).toContain("secret result");
  });

  test("says what starts a helper to anyone, but not what the finding is to be about", async () => {
    const { id, plan } = roof(SAM);
    const on = { ...START, when: "posts_finding" as const, who: null, to: plan.id };
    site.world.deps.agents.db.query("DELETE FROM triggers WHERE job_id = ?").run(id);
    jobs.addTrigger(id, { ...on, topic: "secret topic" }, 0);
    const page = await look(id, sam);
    expect(page.helpers[2]!.startsWhen).toBe("a helper finds something");
    expect(page.triggers.map((t) => t.text)).toEqual([
      "When a helper finds something, Plan starts",
    ]);
    // The same in the list of all his work.
    const { work } = await site.json<StartData>("/api/start", sam);
    const item = work.find((w) => w.id === plan.id)!;
    expect(item).toMatchObject({ status: "waiting", startsWhen: "a helper finds something" });
    expect(statusOf(item, Date.now())).toBe("Starts when a helper finds something");
    expect(work.filter((w) => w.startsWhen !== null)).toHaveLength(1);
  });

  test("is there for its own conversation and nobody else, whatever is asked of it", async () => {
    const { id, prices } = roof(SAM);
    for (const cookie of [robin]) {
      expect((await site.ask(`/api/jobs/${id}`, { cookie })).status).toBe(404);
      expect((await ask(`/api/jobs/${id}/posts`, cookie, { text: "hello" })).status).toBe(404);
      expect((await ask(`/api/jobs/${id}/stop`, cookie, {})).status).toBe(404);
      expect((await ask(`/api/jobs/${id}/stop`, cookie, { helper: prices.id })).status).toBe(404);
    }
    expect((await site.ask(`/api/jobs/${id}`)).status).toBe(401);
    expect(site.world.deps.agents.get(prices.id)!.status).toBe("running");
    expect(jobs.get(id)!.endedAt).toBeNull();
    expect(jobs.posts(id)).toEqual([]);
  });

  test("read again says only that nothing changed, until something has", async () => {
    const { id, forecast } = roof(ROBIN);
    const first = await site.json<JobRead>(`/api/jobs/${id}`, robin);
    const again = () => site.json<JobRead>(`/api/jobs/${id}?seen=${first.tag}`, robin);
    expect(await again()).toEqual({ tag: first.tag, job: null });
    postAsHelper(jobs, forecast, { kind: "update", body: { text: "Two more to check." } });
    expect(texts((await again()).job!)).toContain("Two more to check.");
  });

  test("a question is open until it is answered, or its helper is done", async () => {
    const { id, forecast, prices } = roof(ROBIN);
    const body = { question: "Which store?", best_guess: "The closest" };
    const open = async () =>
      (await look(id, robin)).lines.filter((l) => l.unanswered).map((l) => l.from);
    for (const a of [forecast, prices]) postAsHelper(jobs, a, { kind: "question", body });
    expect(await open()).toEqual([forecast.id, prices.id]);
    // To everyone is not an answer to one of them.
    tellHelper(jobs, { jobId: id, to: null, text: "Keep it short." });
    expect(await open()).toEqual([forecast.id, prices.id]);
    tellHelper(jobs, { jobId: id, to: prices, text: "The closest is right." });
    expect(await open()).toEqual([forecast.id]);
    finish(forecast, "Rain at 4.");
    expect(await open()).toEqual([]);
  });

  test("shows a redirect and why, and a finding that was wrong as wrong", async () => {
    const { id, forecast, prices } = roof(ROBIN);
    const found = postAsHelper(jobs, forecast, {
      kind: "finding",
      body: { topic: "t", evidence: "e", source: "s", conclusion: "Dry all day" },
    });
    jobs.markWrong(found.ok ? found.post.seq : 0, "that was Friday");
    redirectHelper(jobs, prices, "Two people, not three.", "Sam comes at noon");
    const { lines } = await look(id, robin);
    expect(lines.find((l) => l.kind === "finding")!.wrong).toBe("that was Friday");
    expect(lines.at(-1)).toMatchObject({
      kind: "redirect",
      from: "edmund",
      to: prices.id,
      text: "Two people, not three.",
      more: "Sam comes at noon",
    });
  });
});

describe("what came of a job", () => {
  test("is what each helper handed in, the latest first, with the files that can be opened", async () => {
    const { id, forecast, prices } = roof(ROBIN);
    const kept = join(prices.sandboxPath, "prices.csv");
    const outside = join(site.world.dir, "elsewhere.txt");
    const link = join(prices.sandboxPath, "link.txt");
    writeFileSync(kept, "a,b\n");
    writeFileSync(outside, "not theirs");
    symlinkSync(outside, link);
    finish(forecast, "Rain at 4.");
    await Bun.sleep(2);
    finish(prices, "The closest store.", [outside, kept, link]);
    const page = await look(id, robin);
    expect(page.results.map((r) => [r.text, r.unchecked])).toEqual([
      ["The closest store.", "Sunday"],
      ["Rain at 4.", "Sunday"],
    ]);
    const [file, ...others] = page.results[0]!.files;
    expect(others).toEqual([]);
    expect(file).toMatchObject({ name: "prices.csv", bytes: 4 });
    const at = (i: number) => `/files/job/${prices.id}/${i}`;
    expect(file!.url).toBe(at(1));
    expect(await (await site.ask(at(1), { cookie: robin })).text()).toBe("a,b\n");
    for (const i of [0, 2, 3]) {
      expect((await site.ask(at(i), { cookie: robin })).status).toBe(404);
    }
    expect((await site.ask(at(1), { cookie: sam })).status).toBe(404);
  });

  test("handed in on anyone else's job cannot be opened from the site", async () => {
    const { prices } = roof(SAM);
    const kept = join(prices.sandboxPath, "prices.csv");
    writeFileSync(kept, "a,b\n");
    finish(prices, "The closest store.", [kept]);
    const res = await site.ask(`/files/job/${prices.id}/0`, { cookie: sam });
    expect(res.status).toBe(404);
    // Nor by the operator, from a conversation it was not in.
    expect((await site.ask(`/files/job/${prices.id}/0`, { cookie: robin })).status).toBe(404);
  });

  test("says how it ended: done if anyone finished, and otherwise how it went wrong", async () => {
    const { agents } = site.world.deps;
    const end = async (...how: Array<"done" | "failed" | "canceled">) => {
      const job = jobs.create({ sessionKey: keyOf(ROBIN), title: "t" });
      for (const [i, status] of how.entries()) {
        const a = helper(ROBIN, job.id, `H${i}`);
        agents.finishIfActive(a.id, status, 0);
      }
      jobs.end(job.id);
      return (await look(job.id, robin)).status;
    };
    expect(await end("failed", "done")).toBe("done");
    expect(await end("failed", "canceled")).toBe("failed");
    expect(await end("canceled")).toBe("stopped");
  });
});

describe("from the page", () => {
  test("the operator speaks to Edmund in the channel, and to no helper", async () => {
    const { id, prices } = roof(ROBIN);
    const res = await ask(`/api/jobs/${id}/posts`, robin, { text: "  Skip the big store. " });
    expect(res.status).toBe(200);
    const [post] = jobs.posts(id);
    expect(post).toMatchObject({
      author: "person",
      kind: "message",
      to: null,
      body: { text: "Skip the big store." },
    });
    expect((await look(id, robin)).lines.at(-1)).toMatchObject({ from: "you", kind: "said" });
    // Still to be heard, and by him.
    expect(jobs.unheard().map((u) => u.post.seq)).toEqual([post!.seq]);
    expect(prices.status).toBe("running");
  });

  test("nothing empty or endless is posted, and nobody but the operator posts", async () => {
    const mine = roof(ROBIN);
    for (const text of ["", "   ", 4, undefined, "x".repeat(8_001)]) {
      expect((await ask(`/api/jobs/${mine.id}/posts`, robin, { text })).status).toBe(400);
    }
    const theirs = roof(SAM);
    expect((await ask(`/api/jobs/${theirs.id}/posts`, sam, { text: "hi" })).status).toBe(404);
    expect([...jobs.posts(mine.id), ...jobs.posts(theirs.id)]).toEqual([]);
  });

  test("anyone stops a helper or the whole of their job, and Edmund hears of it", async () => {
    const { id, forecast, prices } = roof(SAM);
    const { agents } = site.world.deps;
    const other = roof(SAM);
    // One that is on another job is not this one's to stop.
    const wrong = await ask(`/api/jobs/${id}/stop`, sam, { helper: other.prices.id });
    expect(wrong.status).toBe(404);
    expect((await ask(`/api/jobs/${id}/stop`, sam, { helper: 7 })).status).toBe(400);
    expect(agents.get(other.prices.id)!.status).toBe("running");

    expect((await ask(`/api/jobs/${id}/stop`, sam, { helper: prices.id })).status).toBe(200);
    expect(agents.get(prices.id)!.status).toBe("canceled");
    expect(agents.get(forecast.id)!.status).toBe("running");
    expect(jobs.get(id)!.endedAt).toBeNull();

    expect((await ask(`/api/jobs/${id}/stop`, sam, {})).status).toBe(200);
    expect(agents.listTeam(id).map((a) => a.status)).toEqual(["canceled", "canceled", "canceled"]);
    expect(jobs.get(id)).toMatchObject({ stoppedBy: "person" });
    expect((await look(id, sam)).status).toBe("stopped");
    expect(jobs.unheard().map((u) => u.post.kind)).toContain("over");
  });
});

describe("a helper among the rest of the work", () => {
  test("goes by its name on a job with others, and by its own title alone", async () => {
    const { id } = roof(SAM);
    const alone = jobs.create({ sessionKey: keyOf(SAM), title: "Tents" });
    const one = helper(SAM, alone.id, "Tents");
    const { work } = await site.json<StartData>("/api/start", sam);
    const shown = (name: string) => work.find((w) => w.title === name)?.team;
    expect(shown("Forecast")).toEqual({
      id,
      title: "Saturday's roof",
      about: "When to work and what to buy",
    });
    expect(shown("Saturday's roof: Tents")).toBeNull();
    // Its page is found from it all the same.
    const page = await site.json<AgentPage>(`/api/agents/${one.id}`, sam);
    expect(page.job).toBe(alone.id);
  });

  test("its steps leave out what the channel has: its posts, and what it was told", async () => {
    const { id, forecast } = roof(ROBIN);
    const record = agentRecorder(forecast.sandboxPath, () => 5);
    const use = (name: string) =>
      record.observe({
        type: "assistant",
        message: { content: [{ type: "tool_use", name, input: { query: "rain" } }] },
      });
    use("WebSearch");
    for (const tool of CHANNEL_TOOLS) use(`mcp__edmund_harness__${tool}`);
    record.told("#4 Edmund: keep it short");
    const { entries } = await site.json<AgentRecord>(`/api/agents/${forecast.id}/record`, robin);
    expect(entries).toEqual([{ at: 5, kind: "did", label: "searching the web", on: "rain" }]);
    expect((await look(id, robin)).helpers[0]!.doing).toBe("Searching the web: rain");
    const ctx = { dataDir: site.world.dataDir, sandboxPath: site.world.dir } as ToolContext;
    expect(new Set(helperTools(ctx).map((t) => t.name))).toEqual(new Set(CHANNEL_TOOLS));
  });
});

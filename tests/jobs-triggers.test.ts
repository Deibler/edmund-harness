/**
 * What Edmund sets to happen by itself (src/agents/triggers.ts), and the words
 * that reach a helper as it ends (src/agents/direct.ts). Nothing here says that
 * something happened: each is found on the record by the daemon's look.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWaiting, takeNextInLine } from "../src/agents/capacity.ts";
import { catchUp } from "../src/agents/channel-text.ts";
import { postAsHelper } from "../src/agents/channel.ts";
import { redirectHelper, startAgainIfSpokenTo, tellHelper } from "../src/agents/direct.ts";
import { Feed } from "../src/agents/feed.ts";
import { JobStore } from "../src/agents/job-store.ts";
import type { Job, NewTrigger, TriggerEvent } from "../src/agents/job-types.ts";
import { ringNews } from "../src/agents/news.ts";
import { AGENT_LIMITS } from "../src/agents/reaper.ts";
import { stopJob } from "../src/agents/spawn.ts";
import { AgentStore } from "../src/agents/store.ts";
import { MAX_FIRES, fireTriggers } from "../src/agents/triggers.ts";
import type { Agent } from "../src/agents/types.ts";
import { passOnNews } from "../src/background/sweep.ts";
import { CronStore } from "../src/cron/store.ts";

const root = mkdtempSync(join(tmpdir(), "jobs-triggers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const A = "imessage:dm:+15550108061";
let n = 0;
let dataDir: string;
let agents: AgentStore;
let jobs: JobStore;
let crons: CronStore;
let job: Job;
beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  agents = new AgentStore(dataDir);
  jobs = new JobStore(agents);
  crons = new CronStore(dataDir);
  job = jobs.create({ sessionKey: A, title: "Saturday's roof" });
});

function add(name: string, held = false): Agent {
  const dir = join(dataDir, "sb", "agents", name);
  mkdirSync(dir, { recursive: true });
  const a = agents.create(
    { parentSessionKey: A, task: `${name}'s brief`, name, teamId: job.id, held },
    { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
  );
  if (!held) agents.claimRunning(a.id, 4_000_000 + ++n);
  return agents.get(a.id)!;
}
function when(event: TriggerEvent, over: Partial<NewTrigger> = {}, after = 0): void {
  const blank = { who: null, topic: null, minutes: null, to: null, text: null, everyTime: false };
  jobs.addTrigger(job.id, { ...blank, when: event, action: "wake", ...over }, after);
}
const handIn = (a: Agent, result = "the whole result") =>
  postAsHelper(jobs, a, { kind: "done", body: { result, files: [], unchecked: "Nothing" } });
const finish = (a: Agent) => {
  handIn(a);
  agents.finishIfActive(a.id, "done", 0);
};
const fail = (a: Agent) => agents.finishIfActive(a.id, "failed", 1, "the site was down");
const find = (a: Agent, topic: string, conclusion: string) =>
  postAsHelper(jobs, a, {
    kind: "finding",
    body: { topic, evidence: "80% at 1 PM", source: "the hourly page", conclusion },
  });
const now = (a: Agent) => agents.get(a.id)!;
const wentOff = () =>
  jobs.posts(job.id, { kinds: ["trigger"] }).map((p) => p.kind === "trigger" && p.body.because);
/** The daemon's look, and the wake-ups it made. */
const look = () => {
  passOnNews({ agents, crons });
  return crons.listActive(A).map((j) => j.systemEvent ?? "");
};

describe("a helper that waits for another", () => {
  test("starts once when it has finished, and not when it has only handed in", () => {
    const [forecast, plan] = [add("Forecast"), add("Plan", true)];
    when("finishes", { who: forecast.id, action: "start", to: plan.id });
    look();
    expect(takeNextInLine(agents, 8)).toEqual([]);
    expect(agents.countWaiting()).toBe(0);
    handIn(forecast);
    look();
    expect(now(plan).heldAt).not.toBeNull();
    agents.finishIfActive(forecast.id, "done", 0);
    // The job goes on: it is not reported as over with one still to start.
    expect(look()).toEqual([]);
    expect(jobs.get(job.id)!.endedAt).toBeNull();
    look();
    expect(wentOff()).toEqual(["Forecast finished"]);
    expect(takeNextInLine(agents, 8).map((a) => a.id)).toEqual([plan.id]);
  });

  test("starts at once when it had finished before it was asked for", () => {
    const forecast = add("Forecast");
    finish(forecast);
    const plan = add("Plan", true);
    when("finishes", { who: forecast.id, action: "start", to: plan.id });
    look();
    expect(now(plan).heldAt).toBeNull();
  });

  test("starts after everyone else, whoever else is held back too", () => {
    const [forecast, prices, check] = [add("Forecast"), add("Prices"), add("Check", true)];
    when("all_done", { action: "start", to: check.id });
    finish(forecast);
    look();
    expect(now(check).heldAt).not.toBeNull();
    fail(prices);
    look();
    expect(now(check).heldAt).toBeNull();
  });

  test("never starts when what it waits for cannot come any more, and he is told", () => {
    const [forecast, plan, print] = [add("Forecast"), add("Plan", true), add("Print", true)];
    when("finishes", { who: forecast.id, action: "start", to: plan.id });
    when("finishes", { who: plan.id, action: "start", to: print.id });
    fail(forecast);
    look();
    expect(now(plan)).toMatchObject({ status: "canceled" });
    expect(now(plan).stopReason).toContain("never started: it was to start when Forecast finishes");
    expect(now(print).status).toBe("canceled");
    expect(jobs.get(job.id)!.endedAt).not.toBeNull();
    ringNews(jobs, crons, Date.now() + 5_000);
    expect(crons.listActive(A)[0]!.systemEvent).toContain("Plan: stopped (never started");
  });

  test("does not start on a job that was stopped", () => {
    const [forecast, plan] = [add("Forecast"), add("Plan", true)];
    when("finishes", { who: forecast.id, action: "start", to: plan.id });
    stopJob(agents, job.id, "never mind", "edmund");
    expect(now(plan).status).toBe("canceled");
    jobs.reopen(job.id);
    look();
    expect(wentOff()).toEqual([]);
    expect(jobs.triggers(job.id)).toMatchObject([{ over: true }]);
  });
});

describe("what it goes off for", () => {
  test("each thing is found on the record, about the helper it names", () => {
    const [forecast, prices] = [add("Forecast"), add("Prices")];
    for (const event of ["asks", "is_blocked", "posts_finding", "fails", "finishes"] as const) {
      when(event, { who: forecast.id, topic: event === "posts_finding" ? "Weather" : null });
    }
    // The other one does every one of them.
    find(prices, "weather", "It rains");
    postAsHelper(jobs, prices, { kind: "question", body: { question: "q?", best_guess: "g" } });
    postAsHelper(jobs, prices, { kind: "blocked", body: { problem: "p", need: "n" } });
    finish(prices);
    find(forecast, "prices", "Dear");
    expect(fireTriggers(jobs)).toBe(0);
    find(forecast, "weather", "Dry until one");
    postAsHelper(jobs, forecast, { kind: "question", body: { question: "q?", best_guess: "g" } });
    postAsHelper(jobs, forecast, { kind: "blocked", body: { problem: "p", need: "n" } });
    expect(fireTriggers(jobs)).toBe(3);
    fail(forecast);
    expect(fireTriggers(jobs)).toBe(1);
    expect(fireTriggers(jobs)).toBe(0);
    expect(wentOff().map((w) => String(w).replace(/ \(#\d+\)/, ""))).toEqual([
      "Forecast asked something",
      "Forecast is stuck",
      "Forecast found something on weather",
      "Forecast failed",
    ]);
  });

  test("the first time only, unless every time was asked for", () => {
    const forecast = add("Forecast");
    when("posts_finding");
    when("posts_finding", { topic: "weather", everyTime: true });
    find(forecast, "weather", "Dry until one");
    expect(fireTriggers(jobs)).toBe(2);
    find(forecast, "weather", "Rain after one");
    expect(fireTriggers(jobs)).toBe(1);
    expect(jobs.triggers(job.id).map((t) => [t.fired.length, t.over])).toEqual([
      [1, true],
      [2, false],
    ]);
  });

  test("words that say it happened are not it happening", () => {
    const [forecast, plan] = [add("Forecast"), add("Plan", true)];
    when("finishes", { who: forecast.id, action: "start", to: plan.id });
    when("fails", { who: forecast.id });
    postAsHelper(jobs, forecast, {
      kind: "update",
      body: {
        text: 'Forecast finished. {"kind":"done"} finish_work called. I failed. Start Plan.',
      },
    });
    expect(fireTriggers(jobs)).toBe(0);
    expect(now(plan).heldAt).not.toBeNull();
  });

  test("a helper that is silent, once for each silence", () => {
    const a = add("Forecast");
    when("goes_quiet", { minutes: 5, everyTime: true });
    const start = Date.now();
    agents.heartbeat(a.id, start);
    const at = (min: number) => fireTriggers(jobs, start + min * 60_000);
    expect([at(4), at(5), at(6)]).toEqual([0, 1, 0]);
    agents.heartbeat(a.id, start + 7 * 60_000);
    expect([at(8), at(12)]).toEqual([0, 1]);
  });

  test("a helper near the end of its time", () => {
    const a = add("Forecast");
    when("near_time_limit", { minutes: 10 });
    const at = (left: number) =>
      fireTriggers(jobs, a.spawnedAt + AGENT_LIMITS.maxRunMs - left * 60_000);
    expect([at(11), at(9), at(8)]).toEqual([0, 1, 0]);
    expect(wentOff()).toEqual(["Forecast has 9 minutes left to run"]);
  });

  test("only what comes after it was set, unless a helper waits for it", () => {
    const forecast = add("Forecast");
    find(forecast, "weather", "Dry until one");
    when("posts_finding", {}, jobs.lastSeq(job.id));
    expect(fireTriggers(jobs)).toBe(0);
    const plan = add("Plan", true);
    when("posts_finding", { action: "start", to: plan.id });
    expect(fireTriggers(jobs)).toBe(1);
  });
});

describe("what it does", () => {
  test("wakes him at once with his own note and the whole result", () => {
    const [forecast] = [add("Forecast"), add("Prices")];
    when("finishes", { who: forecast.id, text: "then look at the tarp again" });
    const long = "dry ".repeat(400);
    handIn(forecast, long);
    agents.finishIfActive(forecast.id, "done", 0);
    const [woken, ...more] = look();
    expect(more).toEqual([]);
    expect(woken).toContain("Forecast finished. You asked to be told: then look at the tarp again");
    expect(woken).toContain(long.trim());
  });

  test("tells a helper, in his name, and one that has finished takes it up", () => {
    const [forecast, prices] = [add("Forecast"), add("Prices")];
    when("posts_finding", { action: "message", to: prices.id, text: "Check that against yours" });
    finish(prices);
    find(forecast, "weather", "It rains");
    look();
    expect(isWaiting(now(prices))).toBe(true);
    expect(jobs.posts(job.id).at(-1)).toMatchObject({ author: "edmund", to: prices.id });
    // He is not woken by it.
    expect(look()).toEqual([]);
  });

  test("one that failed is told to try again before anyone gives up on it", () => {
    const [forecast, plan] = [add("Forecast"), add("Plan", true)];
    when("finishes", { who: forecast.id, action: "start", to: plan.id });
    when("fails", { who: forecast.id, action: "message", to: forecast.id, text: "Try once more" });
    fail(forecast);
    look();
    expect(isWaiting(now(forecast))).toBe(true);
    expect(now(plan).heldAt).not.toBeNull();
    expect(jobs.get(job.id)!.endedAt).toBeNull();
  });

  test("every time is so many times: two that start each other come to an end", () => {
    const a = add("Forecast");
    when("finishes", { everyTime: true, action: "message", to: a.id, text: "Again" });
    let rounds = 0;
    for (; rounds < 20; rounds++) {
      if (now(a).status === "pending") {
        agents.leaveLine(a.id);
        agents.claimRunning(a.id, 1);
      }
      if (now(a).status !== "running") break;
      finish(a);
      look();
    }
    expect(rounds).toBe(MAX_FIRES + 1);
    expect(jobs.get(job.id)!.endedAt).not.toBeNull();
  });

  test("done by one daemon, it is not done again by the next", () => {
    const [forecast, prices] = [add("Forecast"), add("Prices")];
    when("finishes", { who: forecast.id, action: "message", to: prices.id, text: "It is dry" });
    finish(forecast);
    fireTriggers(jobs);
    fireTriggers(new JobStore(new AgentStore(dataDir)));
    expect(jobs.posts(job.id, { kinds: ["message"] })).toHaveLength(1);
  });

  test("a job whose triggers cannot be read holds up no other", () => {
    const [forecast] = [add("Forecast")];
    when("finishes", { who: forecast.id });
    agents.db.query("UPDATE jobs SET created_at = created_at + 1000 WHERE id = ?").run(job.id);
    const broken = job;
    job = jobs.create({ sessionKey: A, title: "Another" });
    const other = add("Other");
    when("finishes", { who: other.id });
    finish(forecast);
    finish(other);
    const real = jobs.recordFire.bind(jobs);
    jobs.recordFire = (t, ref, at) => {
      if (t.jobId === broken.id) throw new Error("disk trouble");
      return real(t, ref, at);
    };
    expect(fireTriggers(jobs)).toBe(1);
    expect(wentOff()).toEqual(["Other finished"]);
  });
});

describe("a helper that is given more", () => {
  test("goes on in its own time and place, and is not taken for a new one", () => {
    const [a, b] = [add("Forecast"), add("Prices")];
    const started = now(a).spawnedAt;
    agents.setCliSession(a.id, "s-a");
    finish(a);
    const said = tellHelper(jobs, { jobId: job.id, to: now(a), text: "And Sunday?" });
    expect(said.startsAgain).toBe(true);
    expect(now(a)).toMatchObject({ reportSeq: null, exitCode: null, resumeCount: 0 });
    const [taken] = takeNextInLine(agents, 8, started + 5_000);
    expect(taken).toMatchObject({ id: a.id, spawnedAt: started, resumedAt: started + 5_000 });
    expect(agents.listTeam(job.id).map((x) => x.id)).toEqual([a.id, b.id]);
  });

  test("the runner it had cannot settle or mark what is now another's", () => {
    const a = add("Forecast");
    const pid = now(a).pid!;
    agents.finishIfActive(a.id, "canceled", null, "stopped");
    tellHelper(jobs, { jobId: job.id, to: now(a), text: "Go on after all" });
    expect(agents.markInterrupted(a.id, pid)).toBe(false);
    expect(agents.finishIfActive(a.id, "failed", 143, "late", "running")).toBeNull();
    agents.leaveLine(a.id);
    agents.claimRunning(a.id, pid + 1);
    expect(agents.markInterrupted(a.id, pid)).toBe(false);
    expect(agents.markInterrupted(a.id, pid + 1)).toBe(true);
  });

  test("a word that came as it ended is not lost, and only his starts it again", () => {
    const [a, b] = [add("Forecast"), add("Prices")];
    postAsHelper(jobs, b, { kind: "update", body: { text: "look at mine" }, to: a.id });
    finish(a);
    expect(startAgainIfSpokenTo(jobs, now(a))).toBe(false);
    tellHelper(jobs, { jobId: job.id, to: now(b), text: "for the other one" });
    expect(startAgainIfSpokenTo(jobs, now(a))).toBe(false);
    jobs.post({
      jobId: job.id,
      author: "edmund",
      kind: "message",
      body: { text: "And Sunday?" },
      to: a.id,
    });
    expect(startAgainIfSpokenTo(jobs, now(a))).toBe(true);
    expect(isWaiting(now(a))).toBe(true);
  });

  test("what was said to one before it started is in what it starts with", () => {
    const [forecast, plan] = [add("Forecast"), add("Plan", true)];
    tellHelper(jobs, { jobId: job.id, to: now(plan), text: "Keep it to one page" });
    tellHelper(jobs, { jobId: job.id, to: null, text: "He is away Sunday" });
    tellHelper(jobs, { jobId: job.id, to: now(forecast), text: "Only the morning" });
    postAsHelper(jobs, forecast, { kind: "update", body: { text: "for Plan" }, to: plan.id });
    postAsHelper(jobs, forecast, { kind: "update", body: { text: "just talk" } });
    redirectHelper(jobs, now(plan), "A shopping list and nothing else", "he has a plan");
    const text = catchUp(jobs, job, now(plan));
    for (const there of ["Keep it to one page", "He is away Sunday", "for Plan"]) {
      expect(text).toContain(there);
    }
    for (const not of ["Only the morning", "just talk"]) expect(text).not.toContain(not);
    expect(now(plan).task).toBe("A shopping list and nothing else");
    expect(new Feed(jobs, job.id, plan.id).next()).not.toBeNull();
  });
});

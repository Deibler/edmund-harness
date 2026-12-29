/**
 * How Edmund hears from his helpers (src/agents/news.ts): what wakes him, how
 * soon, and that nothing is lost or told twice when the daemon stops in the
 * middle.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postAsHelper } from "../src/agents/channel.ts";
import { Feed } from "../src/agents/feed.ts";
import { JobStore } from "../src/agents/job-store.ts";
import type { Job, NewPost } from "../src/agents/job-types.ts";
import { FINDINGS_WAIT_MS, endFinishedJobs, ringNews } from "../src/agents/news.ts";
import { cancelAgent, stopJob } from "../src/agents/spawn.ts";
import { AgentStore } from "../src/agents/store.ts";
import type { Agent } from "../src/agents/types.ts";
import { CronStore } from "../src/cron/store.ts";

const root = mkdtempSync(join(tmpdir(), "jobs-news-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const A = "imessage:dm:+15550108061";
const B = "imessage:dm:+15550108062";

let n = 0;
let dataDir: string;
let agents: AgentStore;
let jobs: JobStore;
let crons: CronStore;
beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  agents = new AgentStore(dataDir);
  jobs = new JobStore(agents);
  crons = new CronStore(dataDir);
});

const newJob = (title = "Saturday's roof", sessionKey = A, quiet = false) =>
  jobs.create({ sessionKey, title, quiet });
function helper(job: Job, name: string): Agent {
  const dir = join(dataDir, "sb", "agents", name);
  mkdirSync(dir, { recursive: true });
  const a = agents.create(
    { parentSessionKey: job.sessionKey, task: "t", name, teamId: job.id },
    { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
  );
  agents.claimRunning(a.id, 0);
  return agents.get(a.id)!;
}
const ask = (a: Agent, question = "Morning or evening?") =>
  postAsHelper(jobs, a, { kind: "question", body: { question, best_guess: "Morning" } });
const find = (a: Agent, conclusion: string) =>
  postAsHelper(jobs, a, {
    kind: "finding",
    body: { topic: "weather", evidence: "80% at 1 PM", source: "the hourly page", conclusion },
  });
const finish = (a: Agent, result: string) => {
  postAsHelper(jobs, a, { kind: "done", body: { result, files: [], unchecked: "the wind" } });
  agents.finishIfActive(a.id, "done", 0);
};
/** One look of the daemon's, `after` this long from now. */
const look = (after = 0) => {
  endFinishedJobs(jobs);
  return ringNews(jobs, crons, Date.now() + after);
};
const wakes = (key = A) => crons.listActive(key).map((j) => j.systemEvent);

describe("what wakes him", () => {
  test("a question at once, with how to answer it", () => {
    const job = newJob();
    ask(helper(job, "Plan"));
    expect(look()).toEqual([A]);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain("Morning or evening?");
    expect(wakes()[0]).toContain("Going on meanwhile with: Morning");
    expect(wakes()[0]).toContain(`post_to_job(job: "${job.id}"`);
    expect(crons.listActive(A)[0]!.nextFireMs).toBeLessThanOrEqual(Date.now());
  });

  test("findings after a while, together; an update never", () => {
    const a = helper(newJob(), "Forecast");
    postAsHelper(jobs, a, { kind: "update", body: { text: "Reading the hourly page" } });
    find(a, "Work in the morning");
    find(a, "The wind is calm");
    expect(look()).toEqual([]);
    expect(look(FINDINGS_WAIT_MS - 1_000)).toEqual([]);
    look(FINDINGS_WAIT_MS + 1_000);
    expect(wakes()).toHaveLength(1);
    for (const said of ["Work in the morning", "The wind is calm", "Reading the hourly page"]) {
      expect(wakes()[0]).toContain(said);
    }
    const quiet = helper(newJob("Another", B), "Forecast");
    postAsHelper(jobs, quiet, { kind: "update", body: { text: "Still reading it" } });
    expect(look(60 * 60_000)).toEqual([]);
  });

  test("a finished job once, with every result written in", () => {
    const job = newJob();
    const [a, b] = [helper(job, "Forecast"), helper(job, "Prices")];
    finish(a!, "Rain after one.");
    look(5_000);
    expect(wakes()).toEqual([]);
    finish(b!, "The tarp is $38.");
    look(5_000);
    look(60_000);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain("is finished");
    expect(wakes()[0]).toContain("Rain after one.");
    expect(wakes()[0]).toContain("The tarp is $38.");
    expect(wakes()[0]).toContain("Not checked: the wind");
    expect(jobs.get(job.id)!.endedAt).not.toBeNull();
  });

  test("one that broke is said so, with its last words and why", () => {
    const job = newJob();
    const a = helper(job, "Prices");
    writeFileSync(a.resultPath, "I got as far as the second shop");
    agents.finishIfActive(a.id, "failed", 1, "its CLI exited with 1");
    look(5_000);
    expect(wakes()[0]).toContain("its CLI exited with 1");
    expect(wakes()[0]).toContain("I got as far as the second shop");
  });

  test("a word from a person at once, to him alone, with what to do with it", () => {
    const job = newJob();
    const a = helper(job, "Prices");
    for (const author of ["person", "operator"]) {
      jobs.post({
        jobId: job.id,
        author,
        kind: "message",
        body: { text: `under fifty, ${author}` },
      });
    }
    // Only he directs a helper, so nothing of it reaches one from here.
    expect(new Feed(jobs, job.id, a.id).next()).toBeNull();
    expect(look()).toEqual([A]);
    expect(wakes()[0]).toContain("The person: under fifty, person");
    expect(wakes()[0]).toContain("The operator: under fifty, operator");
    expect(wakes()[0]).toContain("Pass on what the helpers should know");
  });

  test("a quiet job never does", () => {
    const a = helper(newJob("A page", A, true), "Builder");
    ask(a);
    finish(a, "built");
    expect(look(60 * 60_000)).toEqual([]);
  });
});

describe("a job is over when nobody is working on it, however the last one ended", () => {
  // Until 2026-12-30 a team was reported by its last member as it finished,
  // so one whose last member was canceled was never reported.
  test("the last helper stopped by someone else: the job is told", () => {
    const job = newJob();
    const [a, b] = [helper(job, "Forecast"), helper(job, "Prices")];
    finish(a!, "Rain after one.");
    cancelAgent(agents, b!.id, "stopped from the job page", "person");
    look(5_000);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain("Rain after one.");
    expect(wakes()[0]).toContain("Prices: stopped");
  });

  test("the last helper stopped by Edmund: the others' results still come", () => {
    const job = newJob();
    const [a, b] = [helper(job, "Forecast"), helper(job, "Prices")];
    finish(a!, "Rain after one.");
    cancelAgent(agents, b!.id, "not needed", "edmund");
    look(5_000);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain("Rain after one.");
  });

  test("the person stopped all of it: he hears at once, and that they know", () => {
    const job = newJob();
    helper(job, "Forecast");
    helper(job, "Prices");
    stopJob(agents, job.id, "stopped from the job page", "person");
    look(3_000);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).toContain("The person stopped it themselves");
    expect(wakes()[0]).not.toContain("Tell the person now");
  });

  test("he stopped all of it himself: he is not told what he did", () => {
    const job = newJob();
    helper(job, "Forecast");
    helper(job, "Prices");
    expect(stopJob(agents, job.id, "never mind", "edmund")).toBe(2);
    expect(look(60 * 60_000)).toEqual([]);
    const lone = newJob();
    cancelAgent(agents, helper(lone, "Plan").id, "never mind", "edmund");
    expect(look(60 * 60_000)).toEqual([]);
    expect(jobs.get(lone.id)!.endedAt).not.toBeNull();
  });
});

describe("nothing is lost and nothing is told twice", () => {
  test("what was posted while the daemon was down is told when it is back", () => {
    const a = helper(newJob(), "Plan");
    ask(a);
    // Another process's store, as the next daemon's is.
    const next = new JobStore(new AgentStore(dataDir));
    expect(ringNews(next, crons)).toEqual([A]);
    expect(wakes()).toHaveLength(1);
  });

  /** Stops the daemon at a step of telling: before the wake-up, or after it. */
  for (const at of ["before the wake-up is made", "after it is made"] as const) {
    test(`a stop ${at}: the next daemon tells it once`, () => {
      const a = helper(newJob(), "Plan");
      ask(a);
      const dies: Pick<CronStore, "create"> = {
        create: (input) => {
          if (at === "after it is made") crons.create(input);
          throw new Error("the daemon died here");
        },
      };
      expect(() => ringNews(jobs, dies)).toThrow("the daemon died here");
      ask(a, "And who is bringing the ladder?");
      look();
      look();
      const all = wakes().join("\n");
      expect(all.match(/Morning or evening\?/g)).toHaveLength(1);
      expect(all.match(/bringing the ladder\?/g)).toHaveLength(1);
    });
  }

  test("a wake-up already told is not made again under the same name", () => {
    const a = helper(newJob(), "Plan");
    ask(a);
    look();
    const [job] = crons.listActive(A);
    crons.markFired(job!, Date.now());
    // The next daemon finds the posts marked for it and not yet as heard.
    agents.db.exec("UPDATE posts SET heard_at = NULL");
    look();
    expect(crons.listActive(A)).toEqual([]);
    expect(jobs.unheard()).toEqual([]);
  });

  test("each conversation hears of its own jobs", () => {
    ask(helper(newJob("Mine", A), "Plan"), "For A?");
    ask(helper(newJob("Theirs", B), "Plan"), "For B?");
    look();
    expect(wakes(A).join()).toContain("For A?");
    expect(wakes(A).join()).not.toContain("For B?");
    expect(wakes(B).join()).toContain("For B?");
  });

  test("his own posts are not told to him", () => {
    const job = newJob();
    helper(job, "Plan");
    const post: NewPost = {
      jobId: job.id,
      author: "edmund",
      kind: "message",
      body: { text: "carry on" },
    };
    jobs.post(post);
    expect(jobs.unheard()).toEqual([]);
  });
});

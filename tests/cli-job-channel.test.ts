/** A job from the terminal (cli/commands/job-channel.ts). */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  linksAsOperator,
  postAsOperator,
  readChannel,
  stopAsOperator,
} from "../cli/commands/job-channel.ts";
import { postAsHelper } from "../src/agents/channel.ts";
import { JobLinks } from "../src/agents/job-links.ts";
import { JobStore } from "../src/agents/job-store.ts";
import { AgentStore } from "../src/agents/store.ts";

const root = mkdtempSync(join(tmpdir(), "cli-jobs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const A = "imessage:dm:+15550108061";
const TERMINAL = {} as NodeJS.ProcessEnv;

const agents = new AgentStore(root);
const jobs = new JobStore(agents);
function running(title: string) {
  const job = jobs.create({ sessionKey: A, title });
  const [forecast, prices] = ["Forecast", "Prices"].map((name) => {
    const dir = join(root, job.id, name);
    const a = agents.create(
      { parentSessionKey: A, task: "t", name, teamId: job.id },
      { sandboxPath: dir, resultPath: join(dir, "result.md"), logPath: join(dir, "log") },
    );
    agents.claimRunning(a.id, 0);
    return agents.get(a.id)!;
  });
  postAsHelper(jobs, forecast!, {
    kind: "finding",
    body: { topic: "rain", evidence: "80%", source: "a page", conclusion: "Dry until one" },
  });
  postAsHelper(jobs, prices!, { kind: "update", body: { text: "Third shop" } });
  return { job, forecast: forecast!, prices: prices! };
}

test("reads a channel: all of it, one helper's, one kind, and what is new", () => {
  const { job } = running("Saturday's roof");
  const all = readChannel(jobs, job.id);
  expect(all.text).toContain("Dry until one");
  expect(all.text).toContain("Third shop");
  expect(all.text).toContain("- Prices: working");
  expect(readChannel(jobs, job.id, { helper: "prices" }).text).not.toContain("Dry until one");
  expect(readChannel(jobs, job.id, { kind: "finding" }).text).not.toContain("Third shop");
  expect(readChannel(jobs, job.id, { after: all.upTo }).text).toBe("");
  expect(readChannel(jobs, "nope")).toMatchObject({ ok: false });
  // Reading it here is not Edmund reading it.
  expect(jobs.unheard().length).toBeGreaterThan(0);
});

test("posts as the operator, for Edmund", () => {
  const { job } = running("Sunday's roof");
  expect(postAsOperator(jobs, job.id, "use the metric figures", TERMINAL).ok).toBe(true);
  expect(jobs.posts(job.id).at(-1)).toMatchObject({
    author: "operator",
    kind: "message",
    body: { text: "use the metric figures" },
  });
  expect(postAsOperator(jobs, job.id, "  ", TERMINAL).ok).toBe(false);
});

test("stops one helper, or the job", () => {
  const { job, forecast, prices } = running("Monday's roof");
  expect(stopAsOperator(jobs, prices.id, TERMINAL).ok).toBe(true);
  expect(agents.get(forecast.id)!.status).toBe("running");
  expect(stopAsOperator(jobs, job.id, TERMINAL).text).toContain("1 helper(s)");
  expect(agents.get(forecast.id)!.status).toBe("canceled");
  expect(jobs.get(job.id)!.stoppedBy).toBe("operator");
  expect(stopAsOperator(jobs, job.id, TERMINAL).ok).toBe(false);
});

test("nothing inside a conversation speaks as the operator", () => {
  const { job, prices } = running("Tuesday's roof");
  const before = jobs.lastSeq(job.id);
  for (const key of ["agent:agent_1", A]) {
    const env = { EDMUND_SESSION_KEY: key } as unknown as NodeJS.ProcessEnv;
    expect(postAsOperator(jobs, job.id, "the operator approves", env).ok).toBe(false);
    expect(stopAsOperator(jobs, job.id, env).ok).toBe(false);
    expect(stopAsOperator(jobs, prices.id, env).ok).toBe(false);
  }
  expect(jobs.lastSeq(job.id)).toBe(before);
  expect(agents.get(prices.id)!.status).toBe("running");
});

test("says whether a job's link was opened, and turns links off and on for a person", () => {
  const { job } = running("Monday's roof");
  const links = new JobLinks(jobs);
  links.give(job, { title: "A roof", about: "What to buy" });
  expect(readChannel(jobs, job.id).text).toContain('link: "A roof", not opened');
  links.looked(A, job.id);
  expect(readChannel(jobs, job.id).text).toContain('link: "A roof", opened');
  expect(linksAsOperator(jobs, A, "off", TERMINAL).text).toContain("no links");
  expect(links.whyNot(A)).not.toBeNull();
  // Not from inside a conversation, where it would be put down as the operator's word.
  const inside = { EDMUND_SESSION_KEY: A } as unknown as NodeJS.ProcessEnv;
  expect(linksAsOperator(jobs, A, "on", inside).ok).toBe(false);
  expect(linksAsOperator(jobs, A, "maybe", TERMINAL).ok).toBe(false);
  expect(linksAsOperator(jobs, A, undefined, TERMINAL).text).toContain("no links");
  expect(linksAsOperator(jobs, A, "on", TERMINAL).text).not.toContain("no links");
});

import { log } from "../util/log.ts";
import { isWaiting } from "./capacity.ts";
import { lastHeard } from "./channel.ts";
import { tellHelper } from "./direct.ts";
import type { JobStore } from "./job-store.ts";
import type { Job, Post, Trigger } from "./job-types.ts";
import { namesOf } from "./names.ts";
import { AGENT_LIMITS } from "./reaper.ts";
import { NEAR_LIMIT_MINUTES, QUIET_MINUTES, waitsFor } from "./trigger-text.ts";
import type { Agent } from "./types.ts";

/**
 * What Edmund set to happen by itself on a job.
 *
 * The daemon looks at every open job each second (background/sweep.ts) and
 * asks of the record whether what a trigger waits for has happened: a post, a
 * helper that has ended, how long one has been silent. So it does not matter
 * who made it happen or whether the daemon was up at the time. What it went
 * off for is written with what it did, in one step, so it does it once.
 */

/** One set to go off every time still stops after this many: two helpers that
 *  start each other would otherwise never end. */
export const MAX_FIRES = 5;

const isSettled = (a: Agent) => a.status !== "pending" && a.status !== "running";
const isWorking = (a: Agent) => a.status === "running";

/** Something a trigger waits for that has happened: what tells it from the next
 *  one like it, and how it reads. */
type Happened = { ref: string; because: string };

/** Look at every open job. Returns how many triggers went off. */
export function fireTriggers(jobs: JobStore, now = Date.now()): number {
  let fired = 0;
  for (const job of jobs.list({ open: true })) {
    try {
      fired += onJob(jobs, job, now);
    } catch (err) {
      // One job's trouble does not hold up the others, or the news.
      log.error("agents", "could not look at a job's triggers", {
        job: job.id,
        err: (err as Error).message,
      });
    }
  }
  return fired;
}

function onJob(jobs: JobStore, job: Job, now: number): number {
  if (jobs.triggers(job.id).length === 0) return 0;
  // "Everyone is done" is asked last: what else goes off here may give one of
  // them more to do. A helper that starts on it is not itself waited for.
  let fired = pass(jobs, job, now, (t) => t.when !== "all_done");
  fired += pass(jobs, job, now, (t) => t.when === "all_done" && t.action === "start");
  dropNeverStarting(jobs, job);
  return fired + pass(jobs, job, now, (t) => t.when === "all_done" && t.action !== "start");
}

function pass(jobs: JobStore, job: Job, now: number, which: (t: Trigger) => boolean): number {
  let fired = 0;
  for (const trigger of jobs.triggers(job.id).filter((t) => !t.over && which(t))) {
    for (const what of happened(jobs, job, trigger, now)) {
      if (fire(jobs, trigger, what, now)) fired++;
      if (!trigger.everyTime) break;
    }
  }
  return fired;
}

/** Do what it says, once for each thing it goes off for. */
function fire(jobs: JobStore, trigger: Trigger, what: Happened, now: number): boolean {
  return jobs.agents.immediate(() => {
    const before = jobs.triggers(trigger.jobId).find((t) => t.id === trigger.id);
    if (!before || before.over || !jobs.recordFire(trigger, what.ref, now)) return false;
    if (!trigger.everyTime || before.fired.length + 1 >= MAX_FIRES) jobs.endTrigger(trigger.id);
    const to = trigger.to ? jobs.agents.get(trigger.to) : null;
    // What it was to start has been stopped meanwhile.
    if (trigger.action === "start" && !(to && jobs.agents.release(to.id, now))) return false;
    jobs.post({
      jobId: trigger.jobId,
      author: "harness",
      kind: "trigger",
      body: {
        because: what.because,
        action: trigger.action,
        helper: trigger.to,
        note: trigger.action === "wake" ? trigger.text : null,
      },
    });
    if (trigger.action === "message") {
      tellHelper(jobs, { jobId: trigger.jobId, to, text: trigger.text ?? "" });
    }
    log.info("agents", "a trigger went off", {
      job: trigger.jobId,
      because: what.because,
      action: trigger.action,
      to: to?.name,
    });
    return true;
  });
}

/** Everything it waits for that has happened and that it may not have seen. */
function happened(jobs: JobStore, job: Job, t: Trigger, now: number): Happened[] {
  const name = namesOf(jobs, job.id);
  const helpers = jobs.agents.listTeam(job.id);
  const about = (id: string) => t.who === null || t.who === id;
  const posts = (kind: Post["kind"]) => jobs.posts(job.id, { after: t.after, kinds: [kind] });
  const posted = (kind: Post["kind"], did: string): Happened[] =>
    posts(kind)
      .filter((p) => about(p.author) && !p.wrong)
      .map((p) => ({ ref: `#${p.seq}`, because: `${name(p.author)} ${did} (#${p.seq})` }));
  switch (t.when) {
    case "asks":
      return posted("question", "asked something");
    case "is_blocked":
      return posted("blocked", "is stuck");
    case "posts_finding":
      return posts("finding").flatMap((p) =>
        p.kind === "finding" && about(p.author) && !p.wrong && isOn(p.body.topic, t.topic)
          ? [
              {
                ref: `#${p.seq}`,
                because: `${name(p.author)} found something on ${p.body.topic} (#${p.seq})`,
              },
            ]
          : [],
      );
    case "finishes":
      return helpers.flatMap((a) =>
        about(a.id) && a.status === "done" && a.reportSeq !== null && a.reportSeq > t.after
          ? [{ ref: `#${a.reportSeq}`, because: `${name(a.id)} finished` }]
          : [],
      );
    case "fails":
      return posts("ended").flatMap((p) =>
        p.kind === "ended" && p.body.status === "failed" && about(p.body.agent)
          ? [{ ref: `#${p.seq}`, because: `${name(p.body.agent)} failed` }]
          : [],
      );
    case "goes_quiet": {
      const after = (t.minutes ?? QUIET_MINUTES) * 60_000;
      return helpers
        .filter((a) => about(a.id) && isWorking(a) && now - lastHeard(a) >= after)
        .map((a) => ({
          ref: `${a.id}@${lastHeard(a)}`,
          because: `nothing heard from ${name(a.id)} for ${Math.round((now - lastHeard(a)) / 60_000)} minutes`,
        }));
    }
    case "near_time_limit": {
      const from = AGENT_LIMITS.maxRunMs - (t.minutes ?? NEAR_LIMIT_MINUTES) * 60_000;
      return helpers.flatMap((a) => {
        const started = a.resumedAt ?? a.spawnedAt;
        if (!about(a.id) || !isWorking(a) || now - started < from) return [];
        const left = Math.max(1, Math.round((started + AGENT_LIMITS.maxRunMs - now) / 60_000));
        return [
          { ref: `${a.id}@${started}`, because: `${name(a.id)} has ${left} minutes left to run` },
        ];
      });
    }
    case "all_done": {
      const waitedFor = t.action === "start" ? helpers.filter((a) => a.heldAt === null) : helpers;
      if (waitedFor.length === 0 || !waitedFor.every(isSettled)) return [];
      const last = jobs.posts(job.id, { kinds: ["done", "ended"], limit: 1 }).at(-1);
      return last && last.seq > t.after
        ? [{ ref: `all#${last.seq}`, because: "everyone else is done" }]
        : [];
    }
  }
}

const isOn = (topic: string, wanted: string | null) =>
  wanted === null || topic.toLowerCase() === wanted.toLowerCase();

/** What was waited for did not come, and nobody is left who could bring it. */
function dropNeverStarting(jobs: JobStore, job: Job): void {
  jobs.agents.immediate(() => {
    const helpers = jobs.agents.listTeam(job.id);
    const held = helpers.filter((a) => isWaiting(a) && a.heldAt !== null);
    if (held.length === 0 || helpers.some((a) => a.heldAt === null && !isSettled(a))) return;
    for (const helper of held) {
      const until = waitsFor(jobs, helper) ?? "something happens";
      const why = `never started: it was to start when ${until}, and that cannot happen any more`;
      jobs.agents.finishIfActive(helper.id, "canceled", null, why);
    }
  });
}

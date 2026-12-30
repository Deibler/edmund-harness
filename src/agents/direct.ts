import type { JobStore } from "./job-store.ts";
import type { Post } from "./job-types.ts";
import { type Agent, MODEL_ENGINE } from "./types.ts";

/**
 * How Edmund directs a helper: a word to it, or another task.
 *
 * One that is working hears it in its channel. One that has ended goes back in
 * line, and the daemon starts it in its own conversation with what was said
 * (spawn.ts launchFromLine). Both are one write with the post, so a helper
 * cannot end in between and never hear it.
 */
export type Said = { post: Post; startsAgain: boolean };

export function tellHelper(
  jobs: JobStore,
  input: {
    jobId: string;
    to: Agent | null;
    text: string;
    /** Set when it settles something: whose decision it is. */
    decision?: "edmund" | "person";
    urgent?: boolean;
    replyTo?: number;
  },
): Said {
  const { jobId, to, text, decision, urgent, replyTo } = input;
  return jobs.agents.immediate(() => {
    const post = jobs.post({
      jobId,
      author: "edmund",
      to: to?.id ?? null,
      urgent,
      replyTo,
      ...(decision
        ? { kind: "decision", body: { text, from: decision } }
        : { kind: "message", body: { text } }),
    });
    return { post, startsAgain: to !== null && startAgain(jobs, to.id) };
  });
}

export function redirectHelper(jobs: JobStore, helper: Agent, task: string, why: string): Said {
  return jobs.agents.immediate(() => {
    const was = jobs.agents.get(helper.id)?.task ?? helper.task;
    jobs.agents.setTask(helper.id, task);
    const post = jobs.post({
      jobId: helper.teamId ?? "",
      author: "edmund",
      kind: "redirect",
      body: { task, was, why },
      to: helper.id,
      urgent: true,
    });
    return { post, startsAgain: startAgain(jobs, helper.id) };
  });
}

/** Whether one that has ended can be given more: an engine's agents are carried
 *  on with that engine's own tool. */
export const canStartAgain = (helper: Agent): boolean => helper.engine === MODEL_ENGINE;

function startAgain(jobs: JobStore, id: string): boolean {
  const helper = jobs.agents.get(id);
  if (!helper?.teamId || !canStartAgain(helper) || !jobs.agents.reopen(id)) return false;
  jobs.reopen(helper.teamId);
  return true;
}

/**
 * For a run that has just ended: go back in line if Edmund wrote to it too late
 * for it to hear. Asked in the write that settles it.
 */
export function startAgainIfSpokenTo(jobs: JobStore, helper: Agent): boolean {
  const jobId = helper.teamId;
  if (!jobId) return false;
  const missed = jobs
    .posts(jobId, { after: jobs.readTo(jobId, helper.id), author: "edmund" })
    .some((p) => p.to === helper.id);
  return missed && startAgain(jobs, helper.id);
}

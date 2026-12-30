import type { JobStore } from "./job-store.ts";
import type { Claim, Job, NewPost, Post, PostBody } from "./job-types.ts";
import type { Agent } from "./types.ts";

/**
 * What a helper may do in its job's channel. The bounds are here, where every
 * post passes, and not in what the helper is told.
 */

/** Posts one helper may make. Handing work in and saying it is stuck are always allowed. */
export const MAX_POSTS = 40;
/** Posts with no finding, decision or finished work among them before the talk is stopped. */
export const CIRCLING_AFTER = 25;
/** A part belongs to whoever claimed it until they have been silent this long.
 *  Working agents went up to 482 s without output (AGENT_LIMITS). */
export const CLAIM_QUIET_MS = 10 * 60_000;

type HelperKind = "update" | "finding" | "question" | "blocked" | "claim" | "done";
export type HelperPost = {
  [K in HelperKind]: {
    kind: K;
    body: PostBody[K];
    to?: string | null;
    urgent?: boolean;
    replyTo?: number | null;
  };
}[HelperKind];
export type Posted = { ok: true; post: Post } | { ok: false; why: string };

const no = (why: string): Posted => ({ ok: false, why });
const isActive = (a: Agent) => a.status === "pending" || a.status === "running";

/** A post by a helper on its own job, or why it was not taken. */
export function postAsHelper(jobs: JobStore, helper: Agent, input: HelperPost): Posted {
  return jobs.agents.immediate(() => {
    const job = helper.teamId ? jobs.get(helper.teamId) : null;
    if (!job) return no("this helper is not on a job with a channel");
    const refused = refusal(jobs, job, helper, input);
    if (refused) return no(refused);
    const post = jobs.post({ ...input, jobId: job.id, author: helper.id } as NewPost);
    if (post.kind === "done") jobs.agents.setReport(helper.id, post.seq);
    return { ok: true, post };
  });
}

function refusal(jobs: JobStore, job: Job, helper: Agent, input: HelperPost): string | null {
  if (input.kind === "done" || input.kind === "blocked") return null;
  const mine = jobs.posts(job.id, { author: helper.id });
  if (mine.length >= MAX_POSTS) {
    return `you have made ${mine.length} posts, the most one helper may. Finish with what you have: finish_work.`;
  }
  if (input.kind === "finding") {
    const same = jobs
      .posts(job.id, { kinds: ["finding"] })
      .find((p) => p.kind === "finding" && p.body.conclusion === input.body.conclusion);
    return same ? `that is already in the channel as #${same.seq}` : null;
  }
  const since = sinceSomethingNew(jobs, job.id);
  if (since < CIRCLING_AFTER) return null;
  if (jobs.posts(job.id, { kinds: ["circling"], after: lastNew(jobs, job.id) }).length === 0) {
    jobs.post({ jobId: job.id, author: "harness", kind: "circling", body: { posts: since } });
  }
  return `the last ${since} posts brought nothing new, so the talk is stopped. Post a finding if you have one, or finish with what you have: finish_work.`;
}

const NEW = ["finding", "decision", "message", "redirect", "done"] as const;

function lastNew(jobs: JobStore, jobId: string): number {
  return jobs.posts(jobId, { kinds: [...NEW], limit: 1 }).at(-1)?.seq ?? 0;
}

function sinceSomethingNew(jobs: JobStore, jobId: string): number {
  return jobs.posts(jobId, {
    after: lastNew(jobs, jobId),
    kinds: ["update", "question", "claim"],
  }).length;
}

/** One spelling of a part, so "The Roof " and "the roof" are the same one. */
const partKey = (part: string): string => part.toLowerCase().replace(/\s+/g, " ").trim();

export type ClaimOutcome =
  | { won: true; post: Post; from: Claim | null }
  | { won: false; held: Claim; done: boolean }
  | { won: false; why: string };

/** Take a part, unless someone else has it. The first to ask gets it. */
export function claimPart(
  jobs: JobStore,
  helper: Agent,
  part: string,
  now = Date.now(),
): ClaimOutcome {
  return jobs.agents.immediate((): ClaimOutcome => {
    const jobId = helper.teamId ?? "";
    const held = jobs.claimOn(jobId, partKey(part));
    if (held && held.agentId !== helper.id) {
      const holder = jobs.agents.get(held.agentId);
      const quiet = !holder || now - lastHeard(holder) > CLAIM_QUIET_MS;
      if (holder?.status === "done") return { won: false, held, done: true };
      if (holder && isActive(holder) && !quiet) return { won: false, held, done: false };
    }
    const posted = postAsHelper(jobs, helper, { kind: "claim", body: { part } });
    if (!posted.ok) return { won: false, why: posted.why };
    jobs.setClaim(jobId, partKey(part), { part, agentId: helper.id, at: now });
    return { won: true, post: posted.post, from: held && held.agentId !== helper.id ? held : null };
  });
}

/** When anything was last heard from a helper. */
export const lastHeard = (a: Agent): number => a.heartbeatAt ?? a.resumedAt ?? a.spawnedAt;

/** A helper of the job by its name or id, however the name is capitalised. */
export function helperNamed(jobs: JobStore, jobId: string, who: string): Agent | null {
  const wanted = who.trim().replace(/^@/, "").toLowerCase();
  const all = jobs.agents.listTeam(jobId);
  return all.find((a) => a.id === who.trim() || a.name?.toLowerCase() === wanted) ?? null;
}

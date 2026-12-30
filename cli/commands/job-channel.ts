/**
 * A job from the terminal: read its channel, say something in it, stop it.
 *
 * What is said here goes to the Edmund of that conversation, who passes it on:
 * nobody but him directs a helper. A command run from inside a conversation
 * would be put down as the operator's word, so those are refused.
 */
import { postLine, standing, whoIsWho } from "../../src/agents/channel-text.ts";
import { helperNamed } from "../../src/agents/channel.ts";
import { JobLinks } from "../../src/agents/job-links.ts";
import type { JobStore } from "../../src/agents/job-store.ts";
import type { Job, PostKind } from "../../src/agents/job-types.ts";
import { namesOf } from "../../src/agents/names.ts";
import { cancelAgent, stopJob } from "../../src/agents/spawn.ts";
import { triggerLines } from "../../src/agents/trigger-text.ts";

export type Said = { ok: boolean; text: string };
const no = (text: string): Said => ({ ok: false, text });

/** Refuses a command that speaks or acts as the operator inside a session. */
function fromInsideSession(env: NodeJS.ProcessEnv = process.env): Said | null {
  const key = env.EDMUND_SESSION_KEY;
  if (!key) return null;
  return no(
    key.startsWith("agent:")
      ? "a helper cannot do this. Post in the channel with your own tools."
      : "this speaks for the operator at the terminal. Use post_to_job or stop_job.",
  );
}

/** The whole channel, or what came after a post, with who is doing what. */
export function readChannel(
  jobs: JobStore,
  jobId: string,
  filter: { helper?: string; kind?: PostKind; after?: number } = {},
): Said & { upTo: number } {
  const job = jobs.get(jobId);
  if (!job) return { ...no(`no job ${jobId}`), upTo: 0 };
  const helper = filter.helper ? helperNamed(jobs, job.id, filter.helper) : null;
  if (filter.helper && !helper) {
    return { ...no(`no helper called "${filter.helper}" on "${job.title}"`), upTo: 0 };
  }
  const name = namesOf(jobs, job.id);
  const posts = jobs.posts(job.id, {
    after: filter.after,
    ...(filter.kind ? { kinds: [filter.kind] } : {}),
  });
  const shown = helper ? posts.filter((p) => p.author === helper.id || p.to === helper.id) : posts;
  const lines = shown.map((p) => `${clock(p.at)}  ${postLine(p, name, { full: helper !== null })}`);
  const head =
    filter.after === undefined
      ? [
          `"${job.title}", ${job.endedAt ? "finished" : "under way"}, for ${job.sessionKey}`,
          ...(helper
            ? [`${helper.name}: ${standing(helper)}`]
            : [...whoIsWho(jobs, job), ...triggerLines(jobs, job.id), ...linkLine(jobs, job)]),
          "",
          ...(lines.length > 0 ? [] : ["(nothing posted yet)"]),
        ]
      : [];
  return { ok: true, text: [...head, ...lines].join("\n"), upTo: jobs.lastSeq(job.id) };
}

function linkLine(jobs: JobStore, job: Job): string[] {
  const link = new JobLinks(jobs).of(job.id);
  if (!link) return [];
  return [`- link: "${link.title}", ${link.openedAt ? "opened" : "not opened"}`];
}

/** Whether a person is given links to follow jobs by, or, with `wanted`, that they are or are not. */
export function linksAsOperator(
  jobs: JobStore,
  sessionKey: string,
  wanted?: string,
  env?: NodeJS.ProcessEnv,
): Said {
  if (wanted !== undefined) {
    const refused = fromInsideSession(env);
    if (refused) return refused;
    if (wanted !== "on" && wanted !== "off") return no("on or off");
    new JobLinks(jobs).wants(sessionKey, wanted === "on");
  }
  const why = new JobLinks(jobs).whyNot(sessionKey);
  return {
    ok: true,
    text: why ? `no links to jobs: ${why}` : "a job worth following comes with a link",
  };
}

/** The operator's word in a job, for its Edmund. He is woken for it at once. */
export function postAsOperator(
  jobs: JobStore,
  jobId: string,
  text: string,
  env?: NodeJS.ProcessEnv,
): Said {
  const refused = fromInsideSession(env);
  if (refused) return refused;
  const job = jobs.get(jobId);
  if (!job) return no(`no job ${jobId}`);
  if (!text.trim()) return no("nothing to post");
  const post = jobs.post({
    jobId: job.id,
    author: "operator",
    kind: "message",
    body: { text: text.trim() },
  });
  return { ok: true, text: `posted #${post.seq}. Edmund is told, and passes on what helpers need` };
}

/** Stop a job, or one helper by its id. */
export function stopAsOperator(jobs: JobStore, id: string, env?: NodeJS.ProcessEnv): Said {
  const refused = fromInsideSession(env);
  if (refused) return refused;
  const why = "stopped by the operator";
  const job: Job | null = jobs.get(id);
  if (job) {
    const stopped = stopJob(jobs.agents, job.id, why, "operator");
    if (stopped > 0) return { ok: true, text: `stopped "${job.title}": ${stopped} helper(s)` };
    return no(`nobody is working on "${job.title}"; nothing to stop`);
  }
  const helper = jobs.agents.get(id);
  if (!helper) return no(`no job or helper ${id}`);
  if (cancelAgent(jobs.agents, helper.id, why, "operator")) {
    return { ok: true, text: `stopped ${helper.name ?? helper.id}` };
  }
  return no(`${helper.name ?? helper.id} is ${standing(helper)}; nothing to stop`);
}

const clock = (at: number) => new Date(at).toTimeString().slice(0, 8);

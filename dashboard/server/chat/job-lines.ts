import { openAsks } from "../../../src/agents/asks.ts";
import type { JobStore } from "../../../src/agents/job-store.ts";
import type { Post, Trigger } from "../../../src/agents/job-types.ts";
import type { Names } from "../../../src/agents/names.ts";
import { starterOf, whenWords } from "../../../src/agents/trigger-text.ts";
import type { Agent } from "../../../src/agents/types.ts";
import type { JobLine } from "./types.ts";

/**
 * A job's channel as a person reads it. What was posted can hold what Edmund
 * knows from elsewhere, so only the operator is shown the words. Everyone else
 * is told who started, who finished and who did not.
 */

type Job = {
  posts: readonly Post[];
  helpers: readonly Agent[];
  triggers: readonly Trigger[];
  name: Names;
};

/** Helpers sent off this close together were sent off as one. */
const TOGETHER_MS = 10_000;
/** A result stands in full on its helper's own page. */
const RESULT_CHARS = 280;

const NOTHING = {
  to: null,
  more: null,
  source: null,
  answers: null,
  unanswered: false,
  wrong: null,
};
const event = (id: string, at: number, text: string): JobLine => ({
  ...NOTHING,
  id,
  at,
  from: null,
  kind: "event",
  text,
});

const inWords = new Intl.ListFormat("en-US", { type: "conjunction" });

/** Who Edmund put on it, and when. One that something else starts is told of as it does. */
function starts({ helpers, triggers, name }: Job): JobLine[] {
  const groups: Agent[][] = [];
  for (const h of helpers) {
    const last = groups.at(-1);
    if (last && h.spawnedAt - last[0]!.spawnedAt < TOGETHER_MS) last.push(h);
    else groups.push([h]);
  }
  return groups.flatMap((group, i) => {
    const now = group.filter((h) => !starterOf(triggers, h)).map((h) => name(h.id));
    if (now.length === 0) return [];
    const did = i === 0 ? "started" : "added";
    return [event(`start-${i}`, group[0]!.spawnedAt, `Edmund ${did} ${inWords.format(now)}`)];
  });
}

const BY: Record<string, string> = { edmund: "Edmund", person: "You", operator: "You" };
const authorOf = (author: string) => (BY[author] === "You" ? "you" : author);

/** What happened, told to anyone it was for. */
function eventOf(post: Post, name: Names, full: boolean): JobLine | null {
  const tell = (text: string) => event(`post-${post.seq}`, post.at, text);
  switch (post.kind) {
    case "trigger": {
      const { action, because, helper } = post.body;
      if (action === "start") {
        const who = helper ? name(helper) : "";
        return tell(full ? `${because}, so ${who} started` : `${who} started`);
      }
      if (!full) return null;
      const told = action === "wake" ? "Edmund" : helper ? name(helper) : "everyone";
      return tell(`${because}, so ${told} was told`);
    }
    case "ended": {
      const who = name(post.body.agent);
      const by = BY[post.body.by];
      if (by) return tell(full ? `${by} stopped ${who}` : `${who} was stopped`);
      return tell(full ? `${who} did not finish: ${post.body.why}` : `${who} did not finish`);
    }
    case "done":
      return full ? null : tell(`${name(post.author)} finished`);
    case "claim":
      return full ? tell(`${name(post.author)} took ${post.body.part}`) : null;
    case "circling":
      return full ? tell("Nothing new was coming, so Edmund was told") : null;
    default:
      return null;
  }
}

type Said = Pick<JobLine, "kind" | "text"> & Partial<Pick<JobLine, "more" | "source">>;

const cut = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > RESULT_CHARS ? `${line.slice(0, RESULT_CHARS - 1).trimEnd()}…` : line;
};

/** What was said, with what stands behind it. */
function saidIn(post: Post): Said | null {
  switch (post.kind) {
    case "update":
    case "message":
      return { kind: "said", text: post.body.text };
    case "decision":
      return { kind: "decision", text: post.body.text };
    case "finding": {
      const { conclusion, evidence, source } = post.body;
      return { kind: "finding", text: conclusion, more: evidence, source };
    }
    case "question":
      return { kind: "question", text: post.body.question, more: post.body.best_guess };
    case "blocked":
      return { kind: "stuck", text: post.body.problem, more: post.body.need };
    case "redirect":
      return { kind: "redirect", text: post.body.task, more: post.body.why };
    case "done":
      return { kind: "result", text: cut(post.body.result) };
    default:
      return null;
  }
}

/** All of it, in order. */
/** When a trigger goes off. What a finding is to be about is Edmund's own word for it. */
export const shownWhen = (jobs: JobStore, t: Trigger, full: boolean): string =>
  whenWords(jobs, full ? t : { ...t, topic: null });

export function linesOf(job: Job, full: boolean): JobLine[] {
  const asked = new Set(openAsks(job.posts).map((p) => p.seq));
  const posted = job.posts.flatMap((post): JobLine[] => {
    const happened = eventOf(post, job.name, full);
    if (happened) return [happened];
    const said = full ? saidIn(post) : null;
    if (!said) return [];
    return [
      {
        ...NOTHING,
        ...said,
        id: `post-${post.seq}`,
        at: post.at,
        from: authorOf(post.author),
        to: post.to,
        answers: post.replyTo === null ? null : `post-${post.replyTo}`,
        unanswered: asked.has(post.seq),
        wrong: post.wrong?.why ?? null,
      },
    ];
  });
  return [...starts(job), ...posted].sort((a, b) => a.at - b.at);
}

import type { JobStore } from "./job-store.ts";
import type { Job, Post } from "./job-types.ts";
import type { Agent } from "./types.ts";

/** How the channel reads, to a helper and to Edmund. */

export type Names = (author: string) => string;

export function namesOf(jobs: JobStore, jobId: string): Names {
  const names = new Map([
    ["edmund", "Edmund"],
    ["person", "The person"],
    ["operator", "The operator"],
    ["harness", "Harness"],
    ...jobs.agents.listTeam(jobId).map((a): [string, string] => [a.id, a.name ?? a.id]),
  ]);
  return (author) => names.get(author) ?? author;
}

const cut = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** Evidence, or a result, longer than this is cut in a list of posts. */
export const EVIDENCE_CHARS = 700;

/** One post, as `#12 Forecast, finding on weather: …`. */
export function postLine(post: Post, name: Names, opts: { full?: boolean } = {}): string {
  const to = post.to ? ` to ${name(post.to)}` : "";
  const re = post.replyTo ? `, answering #${post.replyTo}` : "";
  const head = (what: string) => `#${post.seq} ${name(post.author)}${what}${to}${re}: `;
  const wrong = post.wrong ? `\n  Marked wrong by Edmund: ${post.wrong.why}` : "";
  return head(kindWords(post)) + bodyText(post, name, opts.full === true) + wrong;
}

function kindWords(post: Post): string {
  switch (post.kind) {
    case "finding":
      return `, finding on ${post.body.topic}`;
    case "question":
      return ", question";
    case "blocked":
      return ", blocked";
    case "claim":
      return ", taking a part";
    case "decision":
      return post.body.from === "person" ? ", passing on the person's decision" : ", decision";
    case "done":
      return ", finished";
    case "wrong":
      return ", correction";
    default:
      return "";
  }
}

function bodyText(post: Post, name: Names, full: boolean): string {
  switch (post.kind) {
    case "update":
    case "message":
    case "decision":
      return post.body.text;
    case "finding": {
      const { conclusion, source, evidence } = post.body;
      const shown = full ? evidence : cut(evidence, EVIDENCE_CHARS);
      return `${conclusion}\n  Evidence: ${shown}\n  Source: ${source}`;
    }
    case "question":
      return `${post.body.question}\n  Going on meanwhile with: ${post.body.best_guess}`;
    case "blocked":
      return `${post.body.problem}\n  Needs: ${post.body.need}`;
    case "claim":
      return post.body.part;
    case "done": {
      const { result, files, unchecked } = post.body;
      return [
        full ? result : cut(result, EVIDENCE_CHARS),
        ...(files.length > 0 ? [`  Files: ${files.join(", ")}`] : []),
        `  Not checked: ${unchecked}`,
      ].join("\n");
    }
    case "wrong":
      return `#${post.body.post} is wrong and does not count: ${post.body.why}`;
    case "ended":
      return `${name(post.body.agent)} stopped without handing its work in: ${post.body.why}`;
    case "circling":
      return `the last ${post.body.posts} posts brought nothing new, so the talk was stopped`;
    case "over":
      return "nobody is working on the job any more";
  }
}

/** Where each helper is, in a line each. */
export function whoIsWho(jobs: JobStore, job: Job, notThis?: string): string[] {
  return jobs.agents
    .listTeam(job.id)
    .filter((a) => a.id !== notThis)
    .map((a) => {
      const doing = a.status === "running" && a.statusLine ? `, "${a.statusLine}"` : "";
      return `- ${a.name ?? a.id}${a.role ? ` (${a.role})` : ""}: ${standing(a)}${doing}`;
    });
}

/** A helper's state in a word or two. */
export function standing(a: Agent): string {
  if (a.status === "pending") return a.queuedAt ? "waiting for a place to run" : "starting";
  if (a.status === "running") return "working";
  if (a.status === "done") return "done";
  const how = a.status === "canceled" ? "stopped" : "failed";
  return a.stopReason ? `${how} (${a.stopReason})` : how;
}

const CATCH_UP_CHARS = 6_000;

/**
 * What a helper starting now has missed: what was found and decided, and which
 * parts are taken. The rest it can read for itself.
 */
export function catchUp(jobs: JobStore, job: Job, helper: Agent): string {
  const name = namesOf(jobs, job.id);
  const notes = jobs
    .posts(job.id, { kinds: ["finding", "decision"] })
    .filter((p) => !p.wrong)
    .map((p) => postLine(p, name));
  // From the newest back: what gives way is the oldest.
  const kept: string[] = [];
  let room = CATCH_UP_CHARS;
  for (const line of notes.reverse()) {
    room -= line.length;
    if (room < 0) break;
    kept.unshift(line);
  }
  const left = notes.length - kept.length;
  const taken = jobs.claims(job.id).map((c) => `- ${c.part}: ${name(c.agentId)}`);
  const others = whoIsWho(jobs, job, helper.id);
  return [
    ...(others.length > 0 ? ["Also on this job:", ...others] : []),
    ...(taken.length > 0 ? ["", "Parts already taken:", ...taken] : []),
    ...(kept.length > 0 ? ["", "Found and decided so far:", ...kept] : []),
    ...(left > 0 ? [`(${left} earlier ones: read_channel)`] : []),
  ]
    .join("\n")
    .trim();
}

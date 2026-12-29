import type { JobStore } from "./job-store.ts";
import type { Job, Post, PostBody } from "./job-types.ts";
import { type Names, namesOf } from "./names.ts";
import { waitsFor } from "./trigger-text.ts";
import type { Agent } from "./types.ts";

/** How the channel reads, to a helper and to Edmund. */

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
    case "redirect":
      return ", another task";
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
    case "redirect":
      return `${post.body.task}\n  Why: ${post.body.why}\n  This is in place of the task before it.`;
    case "trigger":
      return triggerText(post.body, name);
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

function triggerText(b: PostBody["trigger"], name: Names): string {
  const who = b.helper ? name(b.helper) : "everyone";
  switch (b.action) {
    case "start":
      return `${b.because}, so ${who} starts`;
    case "message":
      return `${b.because}, so ${who} is told the following`;
    case "wake":
      return `${b.because}. You asked to be told${b.note ? `: ${b.note}` : ""}`;
  }
}

/** Where each helper is, in a line each. */
export function whoIsWho(jobs: JobStore, job: Job, notThis?: string): string[] {
  return jobs.agents
    .listTeam(job.id)
    .filter((a) => a.id !== notThis)
    .map((a) => {
      const doing = a.status === "running" && a.statusLine ? `, "${a.statusLine}"` : "";
      const until = a.heldAt !== null ? waitsFor(jobs, a) : null;
      return `- ${a.name ?? a.id}${a.role ? ` (${a.role})` : ""}: ${standing(a)}${until ? `, starts when ${until}` : ""}${doing}`;
    });
}

/** A helper's state in a word or two. */
export function standing(a: Agent): string {
  if (a.heldAt !== null && a.status === "pending") return "not started yet";
  if (a.status === "pending") return a.queuedAt ? "waiting for a place to run" : "starting";
  if (a.status === "running") return "working";
  if (a.status === "done") return "done";
  const how = a.status === "canceled" ? "stopped" : "failed";
  return a.stopReason ? `${how} (${a.stopReason})` : how;
}

const CATCH_UP_CHARS = 6_000;
/** Worth telling one that comes later: what was found or decided, and what
 *  Edmund told everyone. */
const isNote = (p: Post) =>
  p.kind === "finding" || p.kind === "decision" || (p.kind === "message" && p.author === "edmund");

/**
 * What a helper starting now has missed: what was found, decided and said to
 * it, and which parts are taken. The rest it can read for itself.
 */
export function catchUp(jobs: JobStore, job: Job, helper: Agent): string {
  const name = namesOf(jobs, job.id);
  const notes = jobs
    .posts(job.id, { kinds: ["finding", "decision", "message", "update"] })
    .filter((p) => !p.wrong && (p.to === helper.id || (p.to === null && isNote(p))))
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
    ...(kept.length > 0 ? ["", "So far in the channel:", ...kept] : []),
    ...(left > 0 ? [`(${left} earlier ones: read_channel)`] : []),
  ]
    .join("\n")
    .trim();
}

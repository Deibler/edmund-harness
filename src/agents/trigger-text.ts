import type { JobStore } from "./job-store.ts";
import type { Trigger } from "./job-types.ts";
import { namesOf } from "./names.ts";
import type { Agent } from "./types.ts";

/** How a trigger reads (triggers.ts). */

/** A working helper went up to 8 minutes without a word, and is stopped at 15. */
export const QUIET_MINUTES = 10;
export const NEAR_LIMIT_MINUTES = 15;

/** What a trigger waits for, as "Forecast finishes". */
export function whenWords(jobs: JobStore, t: Trigger): string {
  const who = t.who ? namesOf(jobs, t.jobId)(t.who) : "a helper";
  switch (t.when) {
    case "finishes":
      return `${who} finishes`;
    case "fails":
      return `${who} fails`;
    case "asks":
      return `${who} asks something`;
    case "is_blocked":
      return `${who} is stuck`;
    case "goes_quiet":
      return `${who} is silent for ${t.minutes ?? QUIET_MINUTES} minutes`;
    case "posts_finding":
      return `${who} finds something${t.topic ? ` on ${t.topic}` : ""}`;
    case "near_time_limit":
      return `${who} has ${t.minutes ?? NEAR_LIMIT_MINUTES} minutes left to run`;
    case "all_done":
      return "everyone else is done";
  }
}

/** What starts a helper that was held back; null for one that was not. */
export const starterOf = (triggers: readonly Trigger[], helper: Agent): Trigger | null =>
  triggers.find((t) => t.action === "start" && t.to === helper.id) ?? null;

/** What a helper that has not started is waiting for. */
export function waitsFor(jobs: JobStore, helper: Agent): string | null {
  const its = starterOf(jobs.triggers(helper.teamId ?? ""), helper);
  return its && whenWords(jobs, its);
}

/** Each trigger in a line, and whether it has gone off. */
export function triggerLines(jobs: JobStore, jobId: string): string[] {
  const name = namesOf(jobs, jobId);
  return jobs.triggers(jobId).map((t) => {
    const does = {
      start: `${name(t.to ?? "")} starts`,
      wake: "you are told",
      message: `${t.to ? name(t.to) : "everyone"} is told "${t.text}"`,
    }[t.action];
    const n = t.fired.length;
    const been = n > 0 ? `went off${n > 1 ? ` ${n} times` : ""}` : t.over ? "off" : "not yet";
    return `- when ${whenWords(jobs, t)}, ${does}: ${been}`;
  });
}

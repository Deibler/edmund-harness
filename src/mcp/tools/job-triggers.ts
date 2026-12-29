import { helperNamed } from "../../agents/channel.ts";
import type { JobStore } from "../../agents/job-store.ts";
import type { Job } from "../../agents/job-types.ts";
import type { StartArgs } from "./job-inputs.ts";

/** What is to happen by itself on a job, as Edmund asks for it (agents/triggers.ts). */

/** Asked for by name, kept by id. What a helper waits for may have happened
 *  before it was asked for; anything else counts from now. */
export function setTriggers(jobs: JobStore, job: Job, args: StartArgs): void {
  const id = (name?: string) => (name ? (helperNamed(jobs, job.id, name)?.id ?? null) : null);
  const now = jobs.lastSeq(job.id);
  for (const { name, starts_when: s } of args.helpers) {
    if (!s) continue;
    jobs.addTrigger(
      job.id,
      {
        when: s.when,
        who: id(s.who),
        topic: s.topic ?? null,
        minutes: null,
        action: "start",
        to: id(name),
        text: null,
        everyTime: false,
      },
      0,
    );
  }
  for (const t of args.triggers ?? []) {
    jobs.addTrigger(
      job.id,
      {
        when: t.when,
        who: id(t.who),
        topic: t.topic ?? null,
        minutes: t.minutes ?? null,
        action: t.do === "wake_me" ? "wake" : "message",
        to: id(t.to),
        text: t.text ?? null,
        everyTime: t.every_time === true,
      },
      now,
    );
  }
}

/** What is wrong with what is to happen by itself, before anything starts. */
export function triggerProblem(
  args: StartArgs,
  given: Job | null,
  names: Array<string | undefined>,
): string | null {
  const known = (who?: string) => !who || names.includes(who.trim().toLowerCase());
  const topics = [...(given?.topics ?? []), ...(args.topics ?? [])].map((t) => t.toLowerCase());
  const waits = args.helpers.flatMap((h) =>
    h.starts_when ? [{ ...h.starts_when, by: h.name, to: undefined, minutes: undefined }] : [],
  );
  for (const t of [...waits, ...(args.triggers ?? [])]) {
    for (const who of [t.who, t.to]) {
      if (!known(who)) return `no helper called "${who}" on this job, to ${t.when}`;
    }
    if (t.when === "all_done" && t.who) return "all_done is about everyone: leave `who` out";
    if (t.topic && topics.length > 0 && !topics.includes(t.topic.toLowerCase())) {
      return `"${t.topic}" is not one of the job's topics: ${topics.join(", ")}`;
    }
    if (t.when === "goes_quiet" && (t.minutes ?? 0) > 14) {
      return "a helper silent for 15 minutes is stopped, so goes_quiet takes 14 at most";
    }
    if ("by" in t && t.who?.trim().toLowerCase() === t.by.toLowerCase()) {
      return `${t.by} cannot wait for itself`;
    }
    if ("do" in t && t.do === "message" && !t.text) return "a message needs its `text`";
  }
  if (!given && waits.length === args.helpers.length) {
    return "every helper waits for something, so none would ever start: at least one has to start now";
  }
  return null;
}

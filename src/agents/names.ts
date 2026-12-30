import type { JobStore } from "./job-store.ts";

/** What everyone who writes in a job's channel is called. */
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

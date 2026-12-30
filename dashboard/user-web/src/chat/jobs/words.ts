import { lasted } from "@/lib/time";
import type { JobHelper, JobLine, JobPage } from "@api/chat/types";

/** Silent for longer than this, it is said when it was last heard from. */
const QUIET_MS = 2 * 60_000;

const OVER = new Set<JobHelper["state"]>(["done", "failed", "stopped"]);
const AT_WORK = new Set<JobHelper["state"]>(["working", "asking", "stuck"]);

export const isOver = (h: JobHelper) => OVER.has(h.state);
/** It asked for something, and has not been given it. */
export const isWaiting = (h: JobHelper) => h.state === "asking" || h.state === "stuck";
export const isQuiet = (h: JobHelper, now: number) =>
  AT_WORK.has(h.state) && now - h.heardMs > QUIET_MS;
export const isTurning = (h: JobHelper, now: number) => AT_WORK.has(h.state) && !isQuiet(h, now);

/** What a helper is at, in a few words. */
export function doingOf(h: JobHelper, now: number): string {
  switch (h.state) {
    case "held":
      return `Starts when ${h.startsWhen ?? "Edmund says so"}`;
    case "queued":
      return "Waiting for a free place";
    case "starting":
      return "About to start";
    case "done":
      return "Finished";
    case "failed":
      return "Did not finish";
    case "stopped":
      return "Stopped";
    default:
      return isQuiet(h, now)
        ? `Last heard from ${lasted(now - h.heardMs)} ago`
        : (h.doing ?? "Working on it");
  }
}

/** Something has happened since Edmund sent them off. */
export const hasBegun = (job: JobPage) =>
  job.endedMs !== null || job.lines.some((l) => !l.id.startsWith("start-"));

/** What the channel can be cut down to. */
export const KINDS = {
  all: { label: "Everything", has: () => true },
  questions: {
    label: "Questions",
    has: (l: JobLine) => l.kind === "question" || l.kind === "stuck",
  },
  findings: { label: "Findings", has: (l: JobLine) => l.kind === "finding" },
  decisions: {
    label: "Decisions",
    has: (l: JobLine) => l.kind === "decision" || l.kind === "redirect",
  },
} as const;
export type Kind = keyof typeof KINDS;

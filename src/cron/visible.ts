import type { CronStore } from "./store.ts";
import type { CronJob } from "./types.ts";

/** On a job the person set up themselves on their own page. */
export const PORTAL_EVENT_PREFIX = "[PORTAL_SCHEDULE]";
/** On a reminder of one of their dates (persona/maintainer.ts writes it). */
const DEADLINE = "[Deadline]";

/**
 * A job as the person it is for sees it. Its text is Edmund's note to
 * himself, or something passed to him from another conversation, and is not
 * among what is sent.
 */
export type VisibleJob = Pick<CronJob, "id" | "schedule" | "nextFireMs" | "status"> & {
  title: string;
  /** They set it up themselves, and may delete it. */
  mine: boolean;
};

/** What is set for a conversation, without the nudges Edmund leaves himself or the harness leaves him. */
export function visibleJobs(
  crons: Pick<CronStore, "listForPortal">,
  sessionKey: string,
): CronJob[] {
  return crons
    .listForPortal(sessionKey)
    .filter(
      ({ systemEvent, harnessWritten }) =>
        !/^(?:\[POKE|Self-poke:)/.test(systemEvent) &&
        (!harnessWritten || systemEvent.startsWith(DEADLINE)),
    );
}

/** A message he means to send unasked. */
const isNudge = ({ systemEvent }: CronJob): boolean =>
  /^\[(?:BROWN_NOSE|GHOST)|brown-nose/i.test(systemEvent);

/**
 * Whether the person may be told what a job says. Only what is known to be
 * theirs: what they set up, their dates, and what Edmund scheduled for them,
 * which is what is given a grace. Anything else may be a message passed on or
 * a wake-up for a finished agent, so of a kind not named here only the time is
 * shown. An agent's instructions are the operator's to read.
 */
export function mayBeTold(job: CronJob, operator: boolean): boolean {
  if (isNudge(job) || (job.agent && !operator)) return false;
  const { systemEvent, gracePeriodMs } = job;
  return (
    gracePeriodMs !== null ||
    systemEvent.startsWith(PORTAL_EVENT_PREFIX) ||
    systemEvent.startsWith(DEADLINE)
  );
}

export function asShown(job: CronJob): VisibleJob {
  const { id, schedule, nextFireMs, status, systemEvent } = job;
  const mine = systemEvent.startsWith(PORTAL_EVENT_PREFIX);
  return { id, schedule, nextFireMs, status, mine, title: titleOf(job, mine) };
}

const TITLE_CHARS = 140;

function titleOf(job: CronJob, mine: boolean): string {
  if (isNudge(job)) return "Queued note from Edmund";
  if (mine) return /"([\s\S]*)"/.exec(job.systemEvent)?.[1] ?? "Your scheduled task";
  if (!mayBeTold(job, false)) return "Something Edmund will do";
  const [head = ""] = job.systemEvent
    .replace(/^\[[A-Z_]+\]/, "")
    .trim()
    .split("\n");
  return head.length > TITLE_CHARS
    ? `${head.slice(0, TITLE_CHARS - 1)}…`
    : head || "Scheduled task";
}

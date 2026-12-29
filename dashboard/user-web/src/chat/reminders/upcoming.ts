import { cronWords } from "@/lib/cron";
import { fmtTime } from "@/lib/format";
import { TZ, comingDay } from "@/lib/time";
import type { Scheduled } from "@api/chat/types";

export type Reminder = {
  id: string;
  title: string;
  /** What Edmund will do then, in a sentence, once that is known. */
  line: string;
  /** When it is next. */
  atMs: number;
  /** "every Sunday", for one that comes back. */
  repeats: string | null;
  paused: boolean;
};

/** What is set, the next first. */
export function upcoming(jobs: readonly Scheduled[]): Reminder[] {
  return jobs
    .map(({ id, schedule, nextFireMs, status, title, plain }): Reminder => {
      const once = schedule.kind === "once";
      return {
        id,
        title: plain?.title ?? title,
        line: plain?.line ?? "",
        atMs: once ? schedule.atMs : nextFireMs,
        repeats: once ? null : cronWords(schedule.expr).replace(/ at .*/, ""),
        paused: status === "paused",
      };
    })
    .filter((r) => r.atMs > 0)
    .sort((a, b) => Number(a.paused) - Number(b.paused) || a.atMs - b.atMs);
}

/** The day it falls on, which is also what groups them. */
export const dayOf = (r: Reminder): string => (r.paused ? "Paused" : comingDay(r.atMs));

export const timeOf = (r: Reminder): string => fmtTime(r.atMs, TZ);

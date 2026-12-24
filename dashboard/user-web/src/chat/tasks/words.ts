import { lasted, shortWhen } from "@/lib/time";
import type { WorkItem } from "@api/chat/types";
import type { Page } from "../state/address";

export const isRunning = (w: WorkItem) => w.status === "running" || w.status === "waiting";

/** Where a task stands, as a person would say it. */
export function statusOf(w: WorkItem, now: number): string {
  const took = lasted((w.endedMs ?? now) - w.startedMs);
  switch (w.status) {
    case "waiting":
      return "About to start";
    case "running":
      return `Working on it · ${took}`;
    case "done":
      return `Done in ${took}`;
    case "failed":
      return "Did not finish";
    case "stopped":
      return "Stopped";
  }
}

export const statusAndWhen = (w: WorkItem, now: number) =>
  isRunning(w) ? statusOf(w, now) : `${statusOf(w, now)} · ${shortWhen(w.endedMs ?? w.startedMs)}`;

/** Where what was done is looked at: an agent on its own page, one long step where it was talked about. */
export const placeOf = (w: WorkItem): [page: Page, id: string] =>
  w.kind === "agent" ? ["agent", w.id] : ["moment", String(w.startedMs)];

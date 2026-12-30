import { lasted, shortWhen } from "@/lib/time";
import type { WorkItem } from "@api/chat/types";
import type { Page } from "../state/address";
import type { Work } from "./group";

export const isRunning = (w: Pick<WorkItem, "status">) =>
  w.status === "running" || w.status === "waiting";

/** What is said of one that has not started. */
export const aboutToStart = ({ startsWhen }: Partial<WorkItem>): string =>
  startsWhen ? `Starts when ${startsWhen}` : "About to start";

/** In the place of a result only the operator reads. One helper is done before he has told anybody. */
export const HE_TELLS = "Edmund tells you what came of it.";

type Standing = Pick<WorkItem, "status" | "startedMs" | "endedMs"> & Partial<WorkItem>;

/** Where a task stands, as a person would say it. */
export function statusOf(w: Standing, now: number): string {
  const took = lasted((w.endedMs ?? now) - w.startedMs);
  switch (w.status) {
    case "waiting":
      return aboutToStart(w);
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

export const statusAndWhen = (w: Standing, now: number) =>
  isRunning(w) ? statusOf(w, now) : `${statusOf(w, now)} · ${shortWhen(w.endedMs ?? w.startedMs)}`;

/** The same for all that was done for one thing: a job, a list of them, or the one there is. */
export const placeOfWork = ({ id, job, items }: Work): [page: Page, id: string] =>
  job ? ["job", id] : items.length > 1 ? ["work", id] : placeOf(items[0]!);

/** Where what was done is looked at: an agent on its own page, one long step where it was talked about. */
export const placeOf = (w: WorkItem): [page: Page, id: string] =>
  w.kind === "agent" ? ["agent", w.id] : ["moment", String(w.startedMs)];

import type { JobLine, JobPage } from "@api/chat/types";
import type { Item } from "../thread/useFollow";
import { KINDS, type Kind, hasBegun } from "./words";

/** What the page of a job is made of, one thing under another. */
export type Entry = Item &
  (
    | { kind: "result" | "how" | "scene" }
    | {
        kind: "line";
        line: JobLine;
        /** The same one goes on, a moment later. */
        joined: boolean;
        /** What it answers, when that is not right above it. */
        about: JobLine | null;
      }
  );

export const RESULT = "result";
/** What is said within this of the last goes on from it. */
const GOES_ON_MS = 3 * 60_000;
const PLAIN = new Set<JobLine["kind"]>(["said", "finding"]);

const part = (kind: "result" | "how" | "scene"): Entry => ({ kind, key: kind, id: kind });

function goesOn(line: JobLine, last: JobLine | undefined): boolean {
  return (
    last !== undefined &&
    line.from === last.from &&
    line.to === last.to &&
    line.from !== null &&
    PLAIN.has(line.kind) &&
    PLAIN.has(last.kind) &&
    line.answers === null &&
    line.at - last.at < GOES_ON_MS
  );
}

/** The team as Edmund sent it off, then what was said. Over, what came of it is first. */
export function channelOf(job: JobPage, only: Kind): Entry[] {
  const { lines } = job;
  const top = job.endedMs === null ? [part("scene")] : [part(RESULT), part("how"), part("scene")];
  if (!hasBegun(job)) return top;
  const byId = new Map(lines.map((l) => [l.id, l]));
  const shown = lines.filter(KINDS[only].has);
  return [
    ...(only === "all" ? top : []),
    ...shown.map((line, i): Entry => {
      const last = shown[i - 1];
      const answered = byId.get(line.answers ?? "");
      return {
        kind: "line",
        key: line.id,
        id: line.id,
        line,
        joined: goesOn(line, last),
        about: answered && answered !== last ? answered : null,
      };
    }),
  ];
}

/** Under this many, there is nothing to look through. */
const MANY = 12;

/** What it can be cut down to: nothing while it is short, or all of one kind. */
export function kindsIn(lines: readonly JobLine[]): Kind[] {
  if (lines.length < MANY) return [];
  const some = (Object.keys(KINDS) as Kind[]).filter(
    (k) => k !== "all" && lines.some(KINDS[k].has),
  );
  return some.length > 1 ? ["all", ...some] : [];
}

/** All that was said by one helper, and all that was said to it. */
export function linesWith(helper: string, lines: readonly JobLine[]): JobLine[] {
  const fromAbove = (l: JobLine) => l.from === "edmund" || l.from === "you";
  return lines.filter(
    (l) =>
      l.kind !== "result" &&
      l.kind !== "event" &&
      (l.from === helper || l.to === helper || (l.to === null && fromAbove(l))),
  );
}

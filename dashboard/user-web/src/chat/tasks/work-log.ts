import type { AgentEntry, AgentPage, JobLine, WorkItem } from "@api/chat/types";
import type { Step } from "../thread/Steps";
import type { Item } from "../thread/useFollow";
import { isRunning, statusOf } from "./words";

/** An agent's work as it is read: what was said, between that what was done, and what came of it. */
export type Entry = Item &
  (
    | { kind: "said" | "told"; text: string; atMs: number }
    | { kind: "post"; line: JobLine }
    | { kind: "did"; steps: Step[]; startedMs: number; endedMs: number | null }
    | { kind: "ended"; how: string; text: string | null }
    | { kind: "report"; text: string }
  );

/** Something in the channel of its job, by it or to it, among what it did. */
type Posted = { at: number; kind: "post"; line: JobLine };
export const amongSteps = (record: readonly AgentEntry[], lines: readonly JobLine[]) =>
  [...record, ...lines.map((line): Posted => ({ at: line.at, kind: "post", line }))].sort(
    (a, b) => a.at - b.at,
  );

/** The entry that says how it ended. */
export const ENDED = "ended";
const UNFINISHED: Partial<Record<WorkItem["status"], string>> = {
  failed: "This agent did not finish.",
  stopped: "This agent was stopped before it finished.",
};
const TOLD = "Edmund told you what came of it in your conversation.";

/** All of it: what Edmund asked, how the agent went about it, and what came of it once it is over. */
export function agentLog(
  item: WorkItem,
  { asked, result }: Pick<AgentPage, "asked" | "result">,
  record: ReadonlyArray<AgentEntry | Posted>,
  /** When it was last heard from, if that is a while ago. */
  quietSince: number | null = null,
): Entry[] {
  const log = workLog(record, item.endedMs ?? quietSince, result);
  if (asked) {
    log.unshift({ key: "asked", id: "asked", kind: "told", text: asked, atMs: item.startedMs });
  }
  if (isRunning(item)) return log;
  const text = UNFINISHED[item.status] ?? item.outcome ?? (result ? null : TOLD);
  const how = statusOf(item, item.endedMs ?? item.startedMs);
  log.push({ key: ENDED, id: ENDED, kind: "ended", how, text });
  if (result) log.push({ key: "report", id: "report", kind: "report", text: result });
  return log;
}

/** Steps one after another are one stretch of work, ended by the next thing said. `report` is left out. */
export function workLog(
  record: ReadonlyArray<AgentEntry | Posted>,
  endedMs: number | null,
  report: string | null = null,
): Entry[] {
  const log: Entry[] = [];
  for (const [i, e] of record.entries()) {
    const key = `entry-${i}`;
    const last = log.at(-1);
    if (e.kind !== "did") {
      if (last?.kind === "did") end(last, e.at);
      log.push(
        e.kind === "post"
          ? { key: e.line.id, id: e.line.id, kind: "post", line: e.line }
          : { key, id: key, kind: e.kind, text: e.text, atMs: e.at },
      );
      continue;
    }
    const step: Step = { label: e.label, on: e.on, startedMs: e.at, endedMs: null };
    if (last?.kind !== "did") {
      log.push({ key, id: key, kind: "did", steps: [step], startedMs: e.at, endedMs: null });
      continue;
    }
    end(last, e.at);
    last.endedMs = null;
    last.steps.push(step);
  }
  const last = log.at(-1);
  if (last?.kind === "did" && endedMs !== null) end(last, endedMs);
  // Its last words are its report, which stands at the end.
  if (last?.kind === "said" && last.text.trim() === report?.trim()) log.pop();
  return log;
}

function end(work: Extract<Entry, { kind: "did" }>, atMs: number): void {
  work.endedMs = atMs;
  const step = work.steps.at(-1);
  if (step) step.endedMs ??= atMs;
}

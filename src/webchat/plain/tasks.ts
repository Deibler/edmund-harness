import { closeSync, openSync, readSync } from "node:fs";
import type { Agent } from "../../agents/types.ts";
import type { PlainItem, PlainWords } from "./words.ts";

/**
 * A background task in plain words: what it was for and what came of it. Read
 * from Edmund's instructions and the report he got back, which only the
 * operator may see, so only the operator's tasks are worded.
 */

const ASKED_CHARS = 700;
const REPORT_BYTES = 1_200;

/** While it runs, what it is for; once done, what came of it as well. */
export const wordsKeyOf = (a: Agent): string => `task:${a.id}${a.status === "done" ? ":done" : ""}`;

export function taskItems(agents: readonly Agent[]): PlainItem[] {
  return agents
    .filter((a) => a.status === "done" || !a.title)
    .map((a) => {
      const report = a.status === "done" ? headOf(a.resultPath) : "";
      const asked = `His instructions: ${a.task.slice(0, ASKED_CHARS)}`;
      const text = report ? `${asked}\n\nThe report begins: ${report}` : `${asked}\n\n(no report)`;
      return { key: wordsKeyOf(a), kind: "task", text };
    });
}

export const wordsForTask = (
  words: ReadonlyMap<string, PlainWords>,
  agent: Agent,
): PlainWords | undefined => words.get(wordsKeyOf(agent)) ?? words.get(`task:${agent.id}`);

function headOf(path: string): string {
  let file: number | undefined;
  try {
    file = openSync(path, "r");
    const bytes = Buffer.alloc(REPORT_BYTES);
    return bytes.toString("utf8", 0, readSync(file, bytes, 0, REPORT_BYTES, 0)).trim();
  } catch {
    return "";
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

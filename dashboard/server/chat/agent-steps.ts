import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { activityDetailForTool } from "../../../src/claude/worker.ts";
import { plainStep } from "../../../src/webchat/step-words.ts";
import type { LiveStep } from "./types.ts";

/**
 * What a sub-agent has been doing, read from the log its runner keeps
 * (`scripts/agent-runner.ts`): one line for each event, cut short, with the
 * tool's name near the front. Only names are taken, never what was passed.
 */

/** The end of a long log is what is happening now. */
const READ_BYTES = 512 * 1024;
const STEPS = 40;
const TOOL = /"type":"tool_use","id":"[^"]*","name":"([^"]+)"/;
/** Codex names what it does another way. */
const CODEX_ITEM = /"type":"item\.started","item":\{"id":"[^"]*","type":"(\w+)"/;
const CODEX_TOOLS: Record<string, string> = {
  command_execution: "bash",
  file_change: "edit",
  web_search: "web_search",
};

export function agentSteps(logPath: string, endedMs: number | null): LiveStep[] {
  const steps: LiveStep[] = [];
  for (const line of tail(logPath).split("\n")) {
    const tool = line.match(TOOL)?.[1] ?? CODEX_TOOLS[line.match(CODEX_ITEM)?.[1] ?? ""];
    const at = tool ? Date.parse(line.slice(0, line.indexOf(" "))) : Number.NaN;
    if (Number.isNaN(at)) continue;
    const label = plainStep(activityDetailForTool(tool) ?? "working on it");
    const last = steps.at(-1);
    // Ten commands in a row are one thing being done.
    if (last?.label === label) continue;
    if (last) last.endedMs = at;
    steps.push({ label, startedMs: at, endedMs: null });
  }
  const last = steps.at(-1);
  if (last) last.endedMs = endedMs;
  return steps.slice(-STEPS);
}

function tail(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, READ_BYTES));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { type Doing, doingsIn, recordPath } from "../../../src/agents/record.ts";
import { type Agent, MODEL_ENGINE } from "../../../src/agents/types.ts";
import { sessionFilePath } from "../../../src/claude/session-compact.ts";
import { activityDetailForTool } from "../../../src/claude/worker.ts";
import { plainStep } from "../../../src/webchat/step-words.ts";
import { agentSteps } from "./agent-steps.ts";
import type { AgentEntry } from "./types.ts";

/**
 * An agent's record, read on from where it was last read to: it is looked at
 * every second or two while someone watches, and can be many megabytes.
 *
 * Three sources. The record its runner writes; for an agent from before there
 * was one, the transcript Claude Code keeps; and for the rest the names of the
 * tools in its log.
 */

const KEPT = 48;
/** The start of a transcript longer than this is left out. */
const MOST_BYTES = 24 * 1024 * 1024;

type Kept = { path: string; read: number; doings: Doing[] };

const ofRecord = (line: string): Doing[] => [JSON.parse(line) as Doing];
const ofTranscript = (line: string): Doing[] => {
  if (!line.includes('"type":"assistant"')) return [];
  const event = JSON.parse(line) as { timestamp?: string };
  const at = Date.parse(event.timestamp ?? "");
  return Number.isNaN(at) ? [] : doingsIn(event).map((d) => ({ at, ...d }));
};

/** Claude Code files it under the folder's real path, which here is on another disk. */
function transcriptOf({ sandboxPath }: Agent, session: string): string {
  try {
    return sessionFilePath(realpathSync(sandboxPath), session);
  } catch {
    return sessionFilePath(sandboxPath, session);
  }
}

export class AgentRecords {
  private readonly kept = new Map<string, Kept>();

  /** Everything it said and did, in order. */
  of(agent: Agent): Doing[] {
    const own = this.readOn(agent.id, recordPath(dirname(agent.logPath)), ofRecord);
    if (own) return own;
    if (agent.engine !== MODEL_ENGINE || !agent.cliSessionId) return [];
    return this.readOn(agent.id, transcriptOf(agent, agent.cliSessionId), ofTranscript) ?? [];
  }

  private readOn(id: string, path: string, parse: (line: string) => Doing[]): Doing[] | null {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return null;
    }
    try {
      const { size } = fstatSync(fd);
      const before = this.kept.get(id);
      const same = before?.path === path && before.read <= size;
      const now: Kept = same ? before : { path, read: Math.max(0, size - MOST_BYTES), doings: [] };
      const buffer = Buffer.alloc(size - now.read);
      readSync(fd, buffer, 0, buffer.length, now.read);
      // A line still being written is read next time.
      const whole = buffer.lastIndexOf(10) + 1;
      for (const line of buffer.toString("utf8", 0, whole).split("\n")) {
        try {
          if (line) now.doings.push(...parse(line));
        } catch {
          // Half a line, where a long file was begun in the middle.
        }
      }
      now.read += whole;
      this.keep(id, now);
      return now.doings;
    } finally {
      closeSync(fd);
    }
  }

  private keep(id: string, now: Kept): void {
    this.kept.delete(id);
    this.kept.set(id, now);
    const [oldest] = this.kept.keys();
    if (this.kept.size > KEPT && oldest) this.kept.delete(oldest);
  }
}

const NO_WORD = "working";
const labelOf = (tool: string) => plainStep(activityDetailForTool(tool) ?? "working on it");

type Step = Extract<AgentEntry, { kind: "did" }>;

function stepOf({ at, tool, on }: Extract<Doing, { kind: "did" }>, full: boolean): Step {
  const label = labelOf(tool);
  if (!full || !on) return { at, kind: "did", label, on: null };
  // A tool there is no word for: what it was used for says more than that it worked.
  return label === NO_WORD
    ? { at, kind: "did", label: on, on: null }
    : { at, kind: "did", label, on };
}

/**
 * The record as the page shows it. What an agent writes can hold what Edmund
 * knows from elsewhere, so only the operator is shown its words and what each
 * step was done to (`full`). Everyone else sees the kinds of step it takes.
 */
export function entriesOf(agent: Agent, doings: readonly Doing[], full: boolean): AgentEntry[] {
  const entries: AgentEntry[] = doings.length > 0 ? [] : fromLog(agent);
  for (const d of doings) {
    if (d.kind !== "did") {
      if (full) entries.push(d);
      continue;
    }
    const step = stepOf(d, full);
    const last = entries.at(-1);
    // Ten commands in a row with nothing said about them are one thing being done.
    if (last?.kind === "did" && last.label === step.label && last.on === step.on) continue;
    entries.push(step);
  }
  return entries;
}

const fromLog = (agent: Agent): AgentEntry[] =>
  agentSteps(agent.logPath, agent.finishedAt).map(({ label, startedMs }) => ({
    at: startedMs,
    kind: "did",
    label,
    on: null,
  }));

const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** What it is doing at this moment. */
export function atPresent(entries: readonly AgentEntry[]): string {
  const last = entries.at(-1);
  if (!last) return "Getting started";
  if (last.kind !== "did") return "Thinking it over";
  return sentence(last.on ? `${last.label}: ${last.on}` : last.label);
}

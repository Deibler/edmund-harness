/**
 * What a Grok agent has done so far, in plain words, for grok_progress.
 *
 * The engine sees every event the CLI streams (engine.ts observe) and notes
 * the ones a person would care about, one JSON line per step, in the agent's
 * own folder. The agent log cannot serve: it keeps only the first 500
 * characters of each event, which cuts most tool calls off mid-JSON.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { generatedMediaPath } from "./cli.ts";

export type GrokStep = {
  /** Epoch ms. */
  at: number;
  what: string;
  /** A file the step generated (absolute, still under ~/.grok until the run ends). */
  file?: string;
};

export const progressPath = (agentSandbox: string) => join(agentSandbox, "progress.jsonl");

const clip = (s: string, max: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** Grok's own tools, by name, in words. A name not here reads "using <name>". */
const FUNCTION_WORDS: Readonly<Record<string, string>> = {
  image_gen: "generating an image",
  GenerateImage: "generating an image",
  image_edit: "editing an image",
  video_gen: "generating a video",
  GenerateVideo: "generating a video",
  web_search: "searching the web",
  web_fetch: "reading a web page",
  write: "writing a file",
  search_replace: "editing a file",
};

/** Tool lookups Grok makes for itself: not a step anyone would follow. */
const SILENT_FUNCTIONS = new Set(["search_tool"]);

type StreamEvent = {
  type?: string;
  subtype?: string;
  timestamp_ms?: unknown;
  tool_call?: Record<string, unknown>;
  message?: { content?: Array<{ type?: string; text?: string }> };
};

type CallBody = { args?: Record<string, unknown>; name?: unknown; arguments?: unknown };

const str = (v: unknown) => (typeof v === "string" ? v : "");

function describeFunction(call: CallBody): string | null {
  const name = str(call.name);
  if (!name || SILENT_FUNCTIONS.has(name)) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(str(call.arguments) || "{}");
  } catch {}
  const detail = str(args.prompt) || str(args.query) || str(args.url) || basename(str(args.path));
  const words = FUNCTION_WORDS[name] ?? `using ${name}`;
  return detail ? `${words}: ${clip(detail, 90)}` : words;
}

function describeCall(key: string, call: CallBody): string | null {
  const args = call.args ?? {};
  if (key === "function") return describeFunction(call);
  if (key === "readToolCall") return `reading ${basename(str(args.path)) || "a file"}`;
  if (key === "shellToolCall") {
    const what = str(args.description) || str(args.command).split("\n")[0] || "";
    return `running a command: ${clip(what, 90)}`;
  }
  // Any other kind Grok adds ("editToolCall", "grepToolCall"…), by its name.
  const kind = key.replace(/ToolCall$/, "");
  const path = basename(str(args.path));
  return path ? `${kind} ${path}` : kind;
}

/** The step an event is, or null for the ones nobody needs (thinking, results). */
export function describeStep(event: unknown, now = Date.now()): GrokStep | null {
  const evt = event as StreamEvent;
  if (!evt || typeof evt !== "object") return null;
  const at = typeof evt.timestamp_ms === "number" ? evt.timestamp_ms : now;

  if (evt.type === "tool_call" && evt.tool_call) {
    if (evt.subtype === "completed") {
      const file = generatedMediaPath(event);
      return file ? { at, what: `made ${basename(file)}`, file } : null;
    }
    if (evt.subtype !== "started") return null;
    const entry = Object.entries(evt.tool_call).find(
      ([key, value]) => (key === "function" || key.endsWith("ToolCall")) && value,
    );
    if (!entry) return null;
    const what = describeCall(entry[0], entry[1] as CallBody);
    return what ? { at, what } : null;
  }

  if (evt.type === "assistant") {
    const said = (evt.message?.content ?? [])
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text)
      .join(" ");
    return said.trim() ? { at, what: `said: "${clip(said, 160)}"` } : null;
  }
  return null;
}

/** Note a step. Progress is a courtesy: a write that fails never stops the run. */
export function recordStep(agentSandbox: string, step: GrokStep): void {
  try {
    appendFileSync(progressPath(agentSandbox), `${JSON.stringify(step)}\n`);
  } catch {}
}

/** Every step noted so far, oldest first; a torn last line is skipped. */
export function readSteps(agentSandbox: string): GrokStep[] {
  let raw: string;
  try {
    raw = readFileSync(progressPath(agentSandbox), "utf8");
  } catch {
    return [];
  }
  const steps: GrokStep[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line) as GrokStep;
      if (typeof step.at === "number" && typeof step.what === "string") steps.push(step);
    } catch {}
  }
  return steps;
}

const span = (ms: number) => {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
};

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** How many of the latest steps a report shows. */
const SHOWN_STEPS = 8;

/** grok_progress's answer: where the agent is, its latest steps, what it has made. */
export function progressReport(input: {
  id: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  steps: readonly GrokStep[];
  now: number;
}): string {
  const { id, status, steps, now } = input;
  const last = steps.at(-1);
  const running = status === "pending" || status === "running";
  const lines: string[] = [];

  if (!running) {
    const when = input.finishedAt ? `${span(now - input.finishedAt)} ago` : "";
    lines.push(
      `${id} finished (${status})${when ? ` ${when}` : ""}, after ${steps.length} steps. Its report came to you when it finished.`,
    );
  } else if (!last) {
    lines.push(`${id} is starting up, ${span(now - input.startedAt)} in; no steps yet.`);
  } else {
    lines.push(
      `${id} is working, ${span(now - input.startedAt)} in: ${steps.length} steps so far, the last ${span(now - last.at)} ago.`,
    );
  }

  if (steps.length > 0) {
    const shown = steps.slice(-SHOWN_STEPS);
    lines.push("", steps.length > shown.length ? "Latest steps:" : "Steps:");
    for (const step of shown) lines.push(`${clock(step.at)}  ${step.what}`);
  }

  const made = [...new Set(steps.flatMap((s) => (s.file ? [s.file] : [])))];
  if (running && made.length > 0) {
    lines.push(
      "",
      "Made so far (Read one to see it; they reach this chat's folder when the run ends):",
      ...made,
    );
  }
  if (running) lines.push("", "Tell the person in a line, in your words, what it is doing.");
  return lines.join("\n");
}

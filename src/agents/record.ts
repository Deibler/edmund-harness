import { appendFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * What an agent says and does, written down as it happens for whoever watches
 * it on the website. Its log cannot serve: that keeps the first 500 characters
 * of each event, which cuts most of them off in the middle. One line for each
 * thing, whichever CLI runs the agent.
 */
export type Doing =
  | { at: number; kind: "said"; text: string }
  /** `on` is what it was done to, in a few words: a search, a page, a file. */
  | { at: number; kind: "did"; tool: string; on: string }
  /** A message from Edmund while it worked. */
  | { at: number; kind: "told"; text: string };

type Done = { kind: "said"; text: string } | { kind: "did"; tool: string; on: string };

const TEXT_CHARS = 20_000;
const ON_CHARS = 120;

/** What a helper talks to its job with. The channel has what was said, so a
 *  page that shows both leaves these steps out. */
export const CHANNEL_TOOLS: ReadonlySet<string> = new Set([
  "post_update",
  "post_finding",
  "ask_question",
  "report_blocked",
  "claim_part",
  "read_channel",
  "finish_work",
]);
export const isChannelStep = (d: Doing): boolean =>
  d.kind === "did" && CHANNEL_TOOLS.has(d.tool.split("__").at(-1) ?? "");

export const recordPath = (agentFolder: string): string => join(agentFolder, "record.jsonl");

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const short = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > ON_CHARS ? `${line.slice(0, ON_CHARS - 1).trimEnd()}…` : line;
};

/** An address without its query, which is where a key would be. */
function pageOf(url: string): string {
  try {
    const { host, pathname } = new URL(url);
    return `${host.replace(/^www\./, "")}${pathname === "/" ? "" : pathname}`;
  } catch {
    return "";
  }
}

const READS = new Set("cat sed head tail less ls find grep rg wc file stat jq".split(" "));
const A_FILE = /^[\w%+,./~-]*\.[A-Za-z0-9]{1,8}$/;
const A_NAME = /^[\w.+-]{1,40}$/;

/**
 * A command as what it is for. Whoever watches is told the file it reads or
 * writes, or the program it runs, and never the command: most of one is noise
 * to them, and it is where a key would be.
 */
export function inPlainWords(command: string): { tool: string; on: string } {
  const line = command
    .trim()
    .replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/, "")
    .replace(/^(?:\w+=\S*\s+)+/, "");
  const written = /^(?:cat|tee)\s*>{0,2}\s*(\S+)\s*<</.exec(line)?.[1];
  if (written) return { tool: "write", on: basename(written.replace(/["']/g, "")) };
  const [first = "", ...words] = line.split("\n")[0]!.split(/\s+/);
  const program = basename(first);
  const file = words
    .map((w) => w.replace(/^["']|["']$/g, ""))
    .find((w) => !w.startsWith("-") && A_FILE.test(w));
  if (READS.has(program)) return { tool: "read", on: file ? basename(file) : "" };
  return { tool: "bash", on: file ? basename(file) : A_NAME.test(program) ? program : "" };
}

function onWhat(input: Record<string, unknown>): string {
  const file = str(input.file_path) || str(input.path) || str(input.notebook_path);
  return short(
    str(input.description) ||
      str(input.query) ||
      str(input.pattern) ||
      (input.url ? pageOf(str(input.url)) : "") ||
      (file && basename(file)) ||
      str(input.prompt),
  );
}

type Loose = Record<string, unknown>;
const asObject = (v: unknown): Loose => (v && typeof v === "object" ? (v as Loose) : {});

function did(tool: string, input: unknown): Done[] {
  if (!tool) return [];
  const given = asObject(input);
  const on = onWhat(given);
  const command = str(given.command);
  const plain = !on && command ? inPlainWords(command) : { tool, on };
  return [{ kind: "did", ...plain, on: short(plain.on) }];
}
const said = (text: unknown): Done[] => {
  const words = str(text).trim();
  return words ? [{ kind: "said", text: words.slice(0, TEXT_CHARS) }] : [];
};

/** A message of the CLI's, in the shape Claude Code and Grok share. */
function inMessage(event: Loose): Done[] {
  // What a helper of its own does is that helper's.
  if (event.parent_tool_use_id) return [];
  const content = asObject(event.message).content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: Loose) => {
    if (part?.type === "text") return said(part.text);
    return part?.type === "tool_use" ? did(str(part.name), part.input) : [];
  });
}

/** Grok's calls: `{ readToolCall: { args } }`, or a function by its name. */
function inGrokCall(event: Loose): Done[] {
  const [key, call] = Object.entries(asObject(event.tool_call))[0] ?? [];
  if (event.subtype !== "started" || !key) return [];
  const body = asObject(call);
  if (key !== "function") return did(key.replace(/ToolCall$/, ""), body.args);
  try {
    return did(str(body.name), JSON.parse(str(body.arguments) || "{}"));
  } catch {
    return did(str(body.name), {});
  }
}

const CODEX_TOOLS: Record<string, string> = {
  command_execution: "bash",
  file_change: "edit",
  web_search: "web_search",
};

function inCodexItem(event: Loose): Done[] {
  const item = asObject(event.item);
  const kind = str(item.type);
  if (event.type === "item.completed") return kind === "agent_message" ? said(item.text) : [];
  if (kind === "mcp_tool_call") return did(str(item.tool), item.arguments);
  const changed = Array.isArray(item.changes) ? asObject(item.changes[0]).path : undefined;
  return did(CODEX_TOOLS[kind] ?? "", { ...item, path: changed });
}

/** What an event of any of the three CLIs says was said or done. */
export function doingsIn(event: unknown): Done[] {
  const e = asObject(event);
  if (e.type === "assistant") return inMessage(e);
  if (e.type === "tool_call") return inGrokCall(e);
  return e.type === "item.started" || e.type === "item.completed" ? inCodexItem(e) : [];
}

/** Writes an agent's record. A line that cannot be written does not stop the agent. */
export function agentRecorder(agentFolder: string, now: () => number = Date.now) {
  const path = recordPath(agentFolder);
  const write = (things: Array<Done | { kind: "told"; text: string }>) => {
    if (things.length === 0) return;
    try {
      appendFileSync(path, things.map((t) => `${JSON.stringify({ at: now(), ...t })}\n`).join(""));
    } catch {}
  };
  return {
    observe: (event: unknown) => write(doingsIn(event)),
    told: (text: string) => write([{ kind: "told", text }]),
  };
}

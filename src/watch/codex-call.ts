/**
 * A tool call as Codex reports it to a hook, in the words the watch's rules
 * are written in.
 *
 * Codex's hooks carry the same fields as Claude Code's (measured on CLI
 * 0.179, 2026-12-18): `tool_name`, `tool_input`, `tool_use_id`, and
 * `tool_response` afterwards. The names differ in three places. A file edit
 * is one `apply_patch` call whose `command` is the patch, where Claude sends
 * a Write or an Edit per file. A web search or page read is `webrun`. And a
 * tool server's name has its hyphens turned to underscores
 * (`mcp__edmund_harness__send_message`). The shell is `Bash` with a
 * `command`, as on Claude.
 */
import { isAbsolute, resolve } from "node:path";
import type { ToolCall } from "./service.ts";

/** Tool servers whose names have a hyphen, which Codex writes as an underscore. */
const HYPHENATED_SERVERS = ["edmund-harness", "chrome-devtools", "computer-use"] as const;

function serverName(tool: string): string {
  for (const name of HYPHENATED_SERVERS) {
    const codex = `mcp__${name.replace(/-/g, "_")}__`;
    if (tool.startsWith(codex)) return `mcp__${name}__${tool.slice(codex.length)}`;
  }
  // A person's own server: `acct-<name>` (src/connections/).
  return tool.startsWith("mcp__acct_") ? `mcp__acct-${tool.slice("mcp__acct_".length)}` : tool;
}

/** One call per file a patch touches, with the lines it adds. */
function patchCalls(patch: string, cwd: string, id: string | undefined): ToolCall[] {
  const calls: ToolCall[] = [];
  type Open = { tool: string; path: string; added: string[] };
  let current: Open | null = null;
  const close = () => {
    if (!current) return;
    const file_path = isAbsolute(current.path) ? current.path : resolve(cwd, current.path);
    const text = current.added.join("\n");
    calls.push({
      tool: current.tool,
      input:
        current.tool === "Write" ? { file_path, content: text } : { file_path, new_string: text },
      id,
    });
    current = null;
  };
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    const moved = /^\*\*\* Move to: (.+)$/.exec(line);
    if (header) {
      close();
      current = {
        tool: header[1] === "Add" ? "Write" : "Edit",
        path: header[2]!.trim(),
        added: [],
      };
    } else if (moved && current) {
      // The destination is a file written too.
      const added: string[] = (current as Open).added;
      close();
      current = { tool: "Write", path: moved[1]!.trim(), added };
    } else if (current && line.startsWith("+")) {
      current.added.push(line.slice(1));
    }
  }
  close();
  return calls;
}

function webCalls(input: Record<string, unknown>, id: string | undefined): ToolCall[] {
  const calls: ToolCall[] = [];
  const list = (key: string) => (Array.isArray(input[key]) ? (input[key] as unknown[]) : []);
  for (const entry of list("search_query")) {
    const q = (entry as { q?: unknown } | null)?.q;
    if (typeof q === "string") calls.push({ tool: "WebSearch", input: { query: q }, id });
  }
  for (const entry of list("open")) {
    const ref = (entry as { ref_id?: unknown } | null)?.ref_id;
    if (typeof ref === "string" && /^https?:\/\//i.test(ref)) {
      calls.push({ tool: "WebFetch", input: { url: ref }, id });
    }
  }
  return calls;
}

/**
 * The calls the watch should weigh for one Codex hook body. Usually one; a
 * patch that touches several files is one for each. A tool this does not
 * know is passed on under its own name, for the rules' default.
 */
export function callsFromCodex(body: {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id?: string;
  cwd?: string;
}): ToolCall[] {
  const { tool_name: tool, tool_input: input, tool_use_id: id } = body;
  if (tool === "apply_patch" && typeof input.command === "string") {
    const calls = patchCalls(input.command, body.cwd ?? "/", id);
    if (calls.length > 0) return calls;
  }
  if (tool === "webrun") {
    const calls = webCalls(input, id);
    if (calls.length > 0) return calls;
  }
  return [{ tool: serverName(tool), input, id }];
}

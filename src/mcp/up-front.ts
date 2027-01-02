/**
 * What the model is told of each tool, and which tools it has from the start.
 *
 * A tool's schema is loaded when it is first wanted (`toolEnv`,
 * src/model/mcp-config.ts), which keeps about 90 of them out of every request.
 * Looking one up is a request of its own: 87 of 245 turns with a person made
 * one before the first word of their answer, and the median one added 2.3 s
 * (2026-12-31 to 2027-01-02). Nearly all were for the same few tools, so a
 * conversation has those from the start, for about 3,200 tokens that are read
 * from the cache after the first time.
 *
 * Measured with the real CLI (2.1.358): a marked tool is called without a
 * lookup, and the cache still holds on a resume, in a copy of the
 * conversation, and when the tool server is 20 s late.
 */
import { isSubagentSession } from "../sessions/key.ts";
import type { ToolDef } from "./tools/types.ts";
import { zodToJsonSchema } from "./zod-to-json.ts";

/**
 * The most looked up before an answer, most first. Each is in every request of
 * every conversation, so one that is wanted now and then does not belong here.
 */
export const UP_FRONT_TOOLS: ReadonlySet<string> = new Set([
  "web_fetch",
  "web_search",
  "send_message",
  "settle",
  "read_skill",
  "search_history",
  "schedule_reminder",
  "check_incoming",
]);

/** What the up-front tools may come to, in characters of definition. */
export const UP_FRONT_BUDGET_CHARS = 16_000;

/** The tool list as it is published. A helper's work is its own, and it looks up what it needs. */
export function publishedTools(tools: readonly ToolDef[], sessionKey: string) {
  const isHelper = isSubagentSession(sessionKey);
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: zodToJsonSchema(t.inputSchema, t.name),
    ...(!isHelper && UP_FRONT_TOOLS.has(t.name) ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
  }));
}

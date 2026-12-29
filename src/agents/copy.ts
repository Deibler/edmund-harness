import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionFilePath } from "../claude/session-compact.ts";
import { type HostAccess, disallowedBuiltinTools } from "../security/policy.ts";
import type { ConversationCopy } from "./types.ts";

/**
 * A helper that starts as a copy of Edmund, with everything said in the
 * conversation so far.
 *
 * It is a second process on a fork of the conversation's transcript. What the
 * model is sent first is word for word what the conversation sends, so all of
 * it is read from the cache and only its task is new: the prompt, the model
 * and the built-in tools stay as they are. What makes it a helper is the tool
 * server, which it starts as one (EDMUND_SESSION_KEY): that offers it a
 * helper's tools and none of Edmund's, whatever it remembers having. Measured
 * on CLI 2.1.358 (2026-12-29): a copy made while the conversation was inside a
 * command read 29,343 tokens from the cache and wrote 640, and its call to
 * send_message was answered that there is no such tool.
 */
const FILE = "copy.json";

/** What it takes to copy this conversation, or why it cannot be. */
export function copyOfConversation(
  argv: string[] | null,
  cwd: string,
  access: HostAccess,
): ConversationCopy | { problem: string } {
  const instead = "Give this helper a brief instead.";
  if (!argv) {
    return {
      problem: `there is no copy to be made from here: this turn is not on Claude Code, or is a job in a session of its own. ${instead}`,
    };
  }
  const session = argOf(argv, "--resume") ?? argOf(argv, "--session-id");
  if (!session) return { problem: `this conversation has no id to copy it by. ${instead}` };
  // On a call the conversation is without its slow tools, and a copy has the
  // tools the conversation has.
  if (argOf(argv, "--disallowedTools") !== disallowedBuiltinTools(access, false)) {
    return { problem: `a copy made during a call would be without the tools for work. ${instead}` };
  }
  return { session, argv, cwd };
}

/** What a helper's process sets for itself. */
const ITS_OWN = new Set([
  "--resume",
  "--session-id",
  "--settings",
  "--mcp-config",
  "--input-format",
]);
const NOT_NEEDED = new Set(["--include-partial-messages", "--replay-user-messages"]);

/** The arguments a copy runs with, less the conversation it carries on. */
export function copyArgs(copy: ConversationCopy, own: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < copy.argv.length; i++) {
    const arg = copy.argv[i]!;
    if (ITS_OWN.has(arg)) i++;
    else if (!NOT_NEEDED.has(arg)) kept.push(arg);
  }
  return [...kept, "--input-format", "stream-json", "--replay-user-messages", ...own];
}

export function writeCopy(agentSandbox: string, copy: ConversationCopy): void {
  const path = join(agentSandbox, FILE);
  writeFileSync(path, JSON.stringify(copy), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function readCopy(agentSandbox: string): ConversationCopy | null {
  try {
    return JSON.parse(readFileSync(join(agentSandbox, FILE), "utf8")) as ConversationCopy;
  } catch {
    return null;
  }
}

export const copyModel = (copy: ConversationCopy): string => argOf(copy.argv, "--model") ?? "";

/**
 * What the conversation had cost by the CLI's own count when it was copied. A
 * copy goes on counting from there, so its own cost is the rise. The CLI
 * writes the count as a process ends and not after each turn, so our ledger,
 * which hears of every turn, is ahead of what a copy starts from.
 */
export function costCarried(copy: ConversationCopy): number {
  try {
    const rows = readFileSync(sessionFilePath(copy.cwd, copy.session));
    const at = rows.lastIndexOf('{"type":"cost-state"');
    if (at < 0) return 0;
    const end = rows.indexOf("\n", at);
    const row = JSON.parse(rows.toString("utf8", at, end < 0 ? undefined : end)) as {
      totalCostUSD?: number;
    };
    return row.totalCostUSD ?? 0;
  } catch {
    return 0;
  }
}

function argOf(argv: string[], flag: string): string | null {
  const at = argv.indexOf(flag);
  return at < 0 ? null : (argv[at + 1] ?? null);
}

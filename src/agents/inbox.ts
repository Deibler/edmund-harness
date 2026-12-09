/**
 * Messages to a sub-agent that is still running.
 *
 * The parent can give a running agent more context, a correction or a nudge.
 * Each message is a line in `inbox.jsonl` in the agent's folder. The runner
 * delivers what has arrived when the CLI's current run ends, by carrying the
 * same conversation on with the messages as its next prompt, and does so
 * again until the inbox is empty. A message marked `interrupt` is not left to
 * wait: the runner stops the CLI at once (SIGINT keeps the conversation up to
 * its last finished step) and carries it on with the message.
 *
 * Taking the inbox renames the file before reading it, so a message written
 * while it is being read lands in a new file and waits for the next take.
 */

import { appendFileSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

export type InboxMessage = {
  text: string;
  /** Stop the agent's current step to hear this now. */
  interrupt: boolean;
  atMs: number;
};

const INBOX = "inbox.jsonl";

function inboxPath(agentSandbox: string): string {
  return join(agentSandbox, INBOX);
}

export function postToAgent(
  agentSandbox: string,
  text: string,
  opts: { interrupt?: boolean; nowMs?: number } = {},
): void {
  const msg: InboxMessage = {
    text,
    interrupt: opts.interrupt === true,
    atMs: opts.nowMs ?? Date.now(),
  };
  appendFileSync(inboxPath(agentSandbox), `${JSON.stringify(msg)}\n`);
}

function parse(raw: string): InboxMessage[] {
  const out: InboxMessage[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line) as Partial<InboxMessage>;
      if (typeof msg.text === "string" && msg.text.trim()) {
        out.push({
          text: msg.text,
          interrupt: msg.interrupt === true,
          atMs: typeof msg.atMs === "number" ? msg.atMs : 0,
        });
      }
    } catch {
      // A torn line is skipped, not fatal.
    }
  }
  return out;
}

/** What is waiting, without taking it. */
export function peekInbox(agentSandbox: string): InboxMessage[] {
  const path = inboxPath(agentSandbox);
  if (!existsSync(path)) return [];
  try {
    return parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/** Take everything waiting, oldest first. */
export function takeInbox(agentSandbox: string): InboxMessage[] {
  const path = inboxPath(agentSandbox);
  if (!existsSync(path)) return [];
  const taking = `${path}.${process.pid}.${Date.now()}.taking`;
  try {
    renameSync(path, taking);
  } catch {
    return [];
  }
  try {
    return parse(readFileSync(taking, "utf8"));
  } finally {
    rmSync(taking, { force: true });
  }
}

/** The prompt that carries a conversation on with what arrived. */
export function followUpPrompt(messages: readonly InboxMessage[]): string {
  const body = messages.map((m) => m.text.trim()).join("\n\n");
  return [
    "Edmund, who gave you this task, sent you more while you worked:",
    "",
    body,
    "",
    "Take it into account and carry on from where you are. Do not redo finished work unless this asks you to. Your final message is still your report.",
  ].join("\n");
}

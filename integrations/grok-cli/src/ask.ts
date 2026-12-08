/**
 * One synchronous exchange with Grok: a question in, its answer out, within
 * a time limit. Used by grok_ask for advice and second opinions, and to talk
 * over a finished agent's work in that agent's own conversation.
 *
 * An ask cannot change anything: no shell, no file writes or edits, no
 * sub-agents (cli.ts READ_ONLY). It can read files, search the web and
 * generate an image (with full host access), collected like an agent's.
 *
 * Every ask is a Grok conversation; its id is the thread that a later ask
 * carries on. Which conversation a thread belongs to is kept in a small file
 * in the data dir (threads.ts), so one chat cannot carry on another's.
 */

import { spawn } from "node:child_process";
import { READ_ONLY, archiveGrokMedia, buildGrokArgs, generatedMediaPath } from "./cli.ts";

export type AskRun = {
  executable: string;
  /** The conversation's folder: what Grok may read, and where images land. */
  workspace: string;
  prompt: string;
  rules: string;
  maxTurns: number;
  model?: string;
  resumeSession?: string;
  /** Run under Grok's own sandbox (no full host access); see buildGrokArgs. */
  sandboxed: boolean;
  timeoutMs: number;
  env: Record<string, string>;
};

export type AskOutcome = {
  /** Grok's answer, or what it said before it was stopped. */
  text: string;
  /** The conversation's id, when Grok got far enough to report it. */
  session: string | null;
  timedOut: boolean;
  /** Set when the CLI failed: its exit code and last error output. */
  error: string | null;
  /** Images or clips it generated, already in the conversation's archive. */
  files: string[];
};

/** How long a stopped ask may take to save its conversation and exit. */
const STOP_GRACE_MS = 5_000;

type AskEvent = {
  type?: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  message?: { content?: Array<{ type?: string; text?: string }> };
};

export async function runAsk(run: AskRun): Promise<AskOutcome> {
  const args = buildGrokArgs({
    rules: run.rules,
    maxTurns: run.maxTurns,
    model: run.model,
    resumeSession: run.resumeSession,
    sandboxed: run.sandboxed,
    disallowed: READ_ONLY,
  });

  return new Promise<AskOutcome>((resolve) => {
    let session: string | null = run.resumeSession ?? null;
    let result: string | null = null;
    let lastAssistant = "";
    let stderr = "";
    let buffer = "";
    let timedOut = false;
    const generated: string[] = [];

    const child = spawn(run.executable, args, {
      cwd: run.workspace,
      env: run.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const read = (line: string) => {
      if (!line.trim()) return;
      let evt: AskEvent;
      try {
        evt = JSON.parse(line) as AskEvent;
      } catch {
        return;
      }
      const media = generatedMediaPath(evt);
      if (media) generated.push(media);
      if (typeof evt.session_id === "string" && evt.session_id) session = evt.session_id;
      if (evt.type === "result" && typeof evt.result === "string") result = evt.result;
      if (evt.type === "assistant") {
        const text = (evt.message?.content ?? [])
          .filter((c) => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("");
        if (text.trim()) lastAssistant = text;
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        read(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) stderr = text.slice(-500);
    });

    // SIGINT keeps the conversation up to its last finished step, so the
    // thread can be carried on; a CLI that ignores it is killed.
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGINT");
      killTimer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
    }, run.timeoutMs);

    let settled = false;
    const settle = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (buffer) read(buffer);
      const text = (result ?? lastAssistant).trim();
      const failed = !timedOut && (spawnError || (code !== 0 && !text));
      resolve({
        text,
        session,
        timedOut,
        error: failed
          ? (spawnError ?? `the Grok CLI exited with code ${code}${stderr ? `: ${stderr}` : ""}`)
          : null,
        files: archiveGrokMedia(generated, run.workspace),
      });
    };

    child.on("error", (err) => settle(null, `the Grok CLI could not start: ${err.message}`));
    child.on("close", (code) => settle(code));
    child.stdin.on("error", () => {});
    child.stdin.end(run.prompt);
  });
}

/** The rules for an ask: who is asking, and what an ask can and cannot do. */
export function askRules(workspace: string): string {
  return [
    "Edmund, an iMessage assistant, is asking you directly, for advice, a second opinion or an answer. You are not talking to the person he is helping.",
    "Answer him plainly and briefly: the answer first, then only what he needs to act on it. Say what you are unsure of.",
    `You may read files in your working directory (the conversation's folder, ${workspace}) and search the web. You cannot run commands, or write or change files, in an ask. If the job needs that, say so: Edmund can hand it to you as a task.`,
    "If you generate an image, it is copied into the conversation's images/ folder for Edmund; give him its path.",
  ].join("\n");
}

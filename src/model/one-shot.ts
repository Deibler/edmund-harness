import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OneShotResult, runClaudeOneShot } from "../claude/one-shot.ts";
import {
  type CodexAgentMessage,
  buildCodexExecArgs,
  codexExecutable,
  codexThreadTotals,
  codexTurnReply,
  parseCodexJsonLine,
} from "../codex/runner.ts";
import { log } from "../util/log.ts";
import { backendForModel } from "./backend.ts";
import { directClaudeEnv } from "./direct-env.ts";
import type { ModelEffort } from "./profile.ts";

export type ModelOneShotInput = {
  /** Existing Claude-style args; common model/prompt/MCP flags are translated for Codex. */
  args: string[];
  input: string;
  timeoutMs: number;
  /** Require a provider-constrained final answer. Only the schema is written to disk. */
  outputSchema?: object;
  /** Keep the minimal filesystem and offline shell even with a scoped MCP server. */
  restrictHost?: boolean;
  env?: Record<string, string>;
  cwd?: string;
  /**
   * Pictures the call is to look at, by path. Name them here as well as in
   * the input. Claude opens a path with its Read tool (the caller passes
   * `--tools Read`). Codex is handed the files when it starts: a call with no
   * tool server runs where it can read almost nothing, and pointed at a path
   * it answered "permission denied" (measured 2026-12-18).
   */
  images?: string[];
  /** Each event the CLI writes, as it comes, in that CLI's own shape. */
  onEvent?: (event: Record<string, unknown>) => void;
};

/** Route satellite model calls through the same model-name convention as turns. */
export async function runModelOneShot(opts: ModelOneShotInput): Promise<OneShotResult> {
  const model = argValue(opts.args, "--model") ?? "";
  if (!opts.outputSchema)
    return backendForModel(model) === "claude"
      ? runClaudeOneShot(opts)
      : runCodexOneShot(opts, model);
  const schema = JSON.stringify(opts.outputSchema);
  if (backendForModel(model) === "claude")
    return runClaudeOneShot({ ...opts, args: [...opts.args, "--json-schema", schema] });
  const dir = mkdtempSync(join(tmpdir(), "edmund-shape-"));
  try {
    const filename = join(dir, "schema.json");
    writeFileSync(filename, schema, { mode: 0o600 });
    return await runCodexOneShot(opts, model, filename);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Every Claude flag a caller may pass, and whether it takes a value. What
 * each becomes on Codex is in `codexOneShotPlan`. A flag that is not here is
 * refused, not skipped: until 2026-12-18 an unknown flag was dropped without
 * a word, `--system-prompt` was one, and so the watch's judge on a Codex
 * model judged with no rules at all and still answered.
 */
const CLAUDE_ONE_SHOT_FLAGS: Record<string, "value" | "switch"> = {
  "--model": "value",
  "--effort": "value",
  "--append-system-prompt": "value",
  "--system-prompt": "value",
  "--mcp-config": "value",
  "--tools": "value",
  // Codex is always started without the user's own servers and rules.
  "--strict-mcp-config": "switch",
  // Codex is never asked for an approval here (approval_policy = never).
  "--permission-mode": "value",
  // No Codex equivalent. The call's timeout is what bounds it.
  "--max-turns": "value",
};

const NO_MCP = '{"mcpServers":{}}';

export type CodexOneShotPlan = {
  systemPrompt: string;
  mcpConfig: string;
  effort: ModelEffort;
  /** No tool server and no shell asked for: almost nothing readable, no network. */
  guest: boolean;
  /** A shell that writes only in its folder and has no network. */
  sandboxed: boolean;
};

/**
 * What a Claude-style one-shot becomes on Codex, or the flag that cannot be
 * translated.
 *
 * The shell follows what the same arguments give Claude. A call that names
 * its tools gets only those, so one that does not name Bash has no free
 * shell: the ghost tick reads text other people wrote and is given
 * `--tools` without Bash for that reason, and on Codex it had an
 * unrestricted one (a file it was asked to create outside its folder was
 * created, 2026-12-18). Codex has no switch that removes its shell, so such
 * a call gets one confined to its folder with no network. A call with a tool
 * server and no tool list has every built-in on Claude, Bash among them, and
 * keeps the open shell here.
 */
export function codexOneShotPlan(
  args: readonly string[],
  backgroundEffort: string | undefined = process.env.EDMUND_BACKGROUND_EFFORT,
): CodexOneShotPlan | { error: string } {
  const given = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    const kind = CLAUDE_ONE_SHOT_FLAGS[flag];
    if (!kind) {
      return {
        error: `this call passes ${flag}, which has no translation for a Codex model (src/model/one-shot.ts)`,
      };
    }
    given.set(flag, kind === "value" ? (args[++i] ?? "") : "");
  }
  const mcpConfig = given.get("--mcp-config") ?? NO_MCP;
  const hasMcp = mcpConfig !== NO_MCP;
  const tools = given.get("--tools");
  const shell = tools === undefined ? hasMcp : tools.split(/[\s,]+/).includes("Bash");
  const guest = !hasMcp && !shell;
  return {
    systemPrompt: given.get("--append-system-prompt") ?? given.get("--system-prompt") ?? "",
    mcpConfig,
    effort: parseEffort(given.get("--effort") ?? backgroundEffort),
    guest,
    sandboxed: !guest && !shell,
  };
}

function runCodexOneShot(
  opts: ModelOneShotInput,
  model: string,
  schemaFile?: string,
): Promise<OneShotResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const plan = codexOneShotPlan(opts.args);
    if ("error" in plan) {
      log.warn("one-shot", "call not started", { model, err: plan.error });
      resolve(failedResult(plan.error, null, "", startedAt, model));
      return;
    }
    let args: string[];
    let executable: string;
    try {
      executable = codexExecutable();
      args = buildCodexExecArgs({
        model,
        effort: plan.effort,
        contextWindowTokens: positiveInt(process.env.EDMUND_CODEX_CONTEXT_WINDOW_TOKENS),
        systemPrompt: plan.systemPrompt,
        mcpConfig: plan.mcpConfig,
        guest: !!opts.restrictHost || plan.guest,
        sandboxed: !opts.restrictHost && plan.sandboxed,
        images: (opts.images ?? []).map((preparedPath) => ({ preparedPath })),
        ephemeral: true,
        outputSchemaPath: schemaFile,
        noWebSearch: !!opts.restrictHost || (!!schemaFile && plan.guest),
      });
    } catch (err) {
      resolve(failedResult((err as Error).message, null, "", startedAt, model));
      return;
    }

    const child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...directClaudeEnv(), ...(opts.env ?? {}) },
      cwd: opts.cwd,
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    // The answer is the model's final message. Its working notes
    // ("commentary") come as messages too and are never the answer.
    const messages: CodexAgentMessage[] = [];
    let text = "";
    let usage: OneShotResult["usage"] = null;
    let eventError: string | null = null;
    let settled = false;

    const settle = (error: string | null, status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      const finalError = error ?? eventError;
      const failed = finalError !== null || status !== 0 || text.trim().length === 0;
      resolve({
        ok: !failed,
        text: text.trim(),
        error: failed
          ? (finalError ??
            (status !== 0
              ? `codex exited ${status}: ${stderr.slice(0, 200)}`
              : "codex produced no output"))
          : null,
        status,
        stderr,
        costUsd: null,
        usage,
        // A new thread each call, so the totals it reports are the call's own.
        planTokens: usage ? codexThreadTotals(usage) : null,
        model,
        numTurns: 1,
        durationMs: Date.now() - startedAt,
      });
    };

    const consume = (line: string) => {
      const event = parseCodexJsonLine(line);
      if (!event) return;
      opts.onEvent?.(event);
      if (event.type === "item.completed" && event.item?.type === "agent_message") {
        if (typeof event.item.text === "string") {
          messages.push({ text: event.item.text, phase: event.item.phase });
          text = codexTurnReply(messages).reply;
        }
      } else if (event.type === "turn.completed") {
        usage = {
          input_tokens: event.usage?.input_tokens,
          output_tokens: event.usage?.output_tokens,
          cache_read_input_tokens: event.usage?.cached_input_tokens,
          cache_creation_input_tokens: event.usage?.cache_write_input_tokens,
        };
        // The turn finished: any earlier `error` event was a transient the
        // CLI recovered from (stream reconnects), not a verdict on this run.
        eventError = null;
      } else if (event.type === "turn.failed") {
        eventError =
          typeof event.error === "string"
            ? event.error
            : (event.error?.message ?? event.message ?? "codex returned error");
      } else if (event.type === "error") {
        // Non-terminal — the CLI is retrying. Only counts if nothing
        // completes afterwards.
        eventError =
          typeof event.error === "string"
            ? event.error
            : (event.error?.message ?? event.message ?? "codex stream error");
      }
    };

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      let newline = stdout.indexOf("\n");
      while (newline !== -1) {
        consume(stdout.slice(0, newline));
        stdout = stdout.slice(newline + 1);
        newline = stdout.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => settle(err.message, null));
    child.on("close", (code) => {
      if (stdout.trim()) consume(stdout);
      settle(null, code);
    });
    child.stdin.end(opts.input);

    const killer = setTimeout(() => {
      terminateProcessTree(child.pid, "SIGTERM");
      setTimeout(() => terminateProcessTree(child.pid, "SIGKILL"), 2_000).unref?.();
      settle(`timed out after ${Math.round(opts.timeoutMs / 1000)}s`, null);
    }, opts.timeoutMs);
  });
}

function argValue(args: string[], flag: string): string | null {
  const index = args.lastIndexOf(flag);
  return index >= 0 ? (args[index + 1] ?? null) : null;
}

function parseEffort(value: string | undefined): ModelEffort {
  return value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
    ? value
    : "medium";
}

function positiveInt(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function failedResult(
  error: string,
  status: number | null,
  stderr: string,
  startedAt: number,
  model: string,
): OneShotResult {
  return {
    ok: false,
    text: "",
    error,
    status,
    stderr,
    costUsd: null,
    usage: null,
    model,
    numTurns: null,
    durationMs: Date.now() - startedAt,
  };
}

function terminateProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch (err) {
      log.debug("one-shot", "process already exited", { err: (err as Error).message });
    }
  }
}

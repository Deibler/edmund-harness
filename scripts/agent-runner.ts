#!/usr/bin/env bun
/**
 * Worker that wraps a single sub-agent model invocation.
 *
 * Args (via env, since we launch detached):
 *   AGENT_ID, AGENT_TASK, AGENT_SANDBOX, AGENT_RESULT, AGENT_LOG,
 *   EDMUND_DATA_DIR (for agents.db + mcp.json)
 *
 * Lifecycle:
 *   1. Claim the agents row (pending → running, pid=self). A row already
 *      settled (the reaper gave up on a slow start, or a cancel) exits here.
 *   2. Spawn the CLI selected by EDMUND_AGENT_MODEL with the task as user
 *      prompt and a focused system prompt (no iMessage persona — the agent
 *      is a worker, not Edmund).
 *   3. Stream stdout to log; capture the final assistant text; stamp a
 *      heartbeat on the row so the reaper can tell quiet from working.
 *   4. Write final text to the result file.
 *   5. Settle the row (status=done|failed) and, if this runner settled it,
 *      wake the parent. SIGTERM (reaper, cancel) writes what the agent had so
 *      far as a partial result instead.
 *
 * A run can be cut off without being ended: the machine shuts down, or
 * `edmund stop` pauses it. Nobody settled the row then, so this runner leaves
 * it active and marked, and the next daemon starts a runner for it again
 * (src/agents/resume.ts) with AGENT_RESUMED=1 and, when the CLI had named its
 * conversation, AGENT_RESUME_SESSION: the same conversation is continued
 * rather than the task begun again.
 *
 * The parent Edmund process polls agents.db via list_agents / check_agent
 * / read_agent_result to see progress and surface results to the user.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configuredAgentModel, notifyParent } from "../src/agents/spawn.ts";
import { AgentStore } from "../src/agents/store.ts";
import { buildCodexExecArgs, codexExecutable, parseCodexJsonLine } from "../src/codex/runner.ts";
import { CronStore } from "../src/cron/store.ts";
import { backendForModel } from "../src/model/backend.ts";
import { directClaudeEnv, isolatedSettingsArgs, workerSettings } from "../src/model/direct-env.ts";
import type { ModelEffort } from "../src/model/profile.ts";
import {
  type HostAccess,
  disallowedBuiltinTools,
  pluginDirArgs,
  pluginDirsFromEnv,
} from "../src/security/policy.ts";
import { recordSpend } from "../src/spend/ledger.ts";
import { installLogSinkFromEnv } from "../src/util/log-sink.ts";
import { log } from "../src/util/log.ts";

const id = must("AGENT_ID");
const task = must("AGENT_TASK");
const sandbox = must("AGENT_SANDBOX");
const resultPath = must("AGENT_RESULT");
const logPath = must("AGENT_LOG");
const dataDir = must("EDMUND_DATA_DIR");

// Mirror this subprocess's console output into daemon.log so agent
// lifecycle shows up in the shared audit trail (the per-agent agent.log
// still captures the full stream; this just surfaces lifecycle hits).
installLogSinkFromEnv(`agent[${id}] `, { session: `agent:${id}` });
log.info("agent", "runner starting", { id, task: task.slice(0, 120) });

const store = new AgentStore(dataDir);
if (!store.claimRunning(id, process.pid)) {
  log.info("agent", "row already settled before start; not running", { id });
  process.exit(0);
}

const mcpConfig = join(dataDir, "run", "mcp.json");
const teamShared = process.env.AGENT_TEAM_SHARED;
const teamId = process.env.AGENT_TEAM_ID;
const role = process.env.AGENT_ROLE;

const teamLines = teamShared
  ? [
      ``,
      `You are part of an agent team (team_id: ${teamId}, role: ${role ?? "member"}).`,
      `Team shared scratch: ${teamShared}`,
      `- READ from ${teamShared} at startup to pick up work other members have already deposited.`,
      `- WRITE intermediate deliverables there (e.g. \`${teamShared}/scout-links.json\`) so downstream teammates can consume them.`,
      `- Name files by role so readers know what's what (\`<role>-<artifact>.<ext>\`).`,
      `- Don't poll: do your part, drop your output in shared, produce your final text, exit.`,
    ]
  : [];

const systemPrompt = [
  `You are a sub-agent working on behalf of Edmund's iMessage assistant.`,
  `You are NOT Edmund and NOT talking to a user directly; your parent will relay results.`,
  ``,
  `Task:`,
  task,
  ``,
  `Your scratch workspace: ${sandbox}`,
  ...teamLines,
  ``,
  "Instructions:",
  "- Do the task in as few steps as possible. Use skills when relevant (call list_skills).",
  "- The send_message and send_attachment tools will not reach the user from here; don't call them. Produce your output as your final assistant text. It will be written to your result file and returned to the parent.",
  `- Be concise. Your final text IS the deliverable. If the task is "summarize X", reply with the summary. If it's "research X and list sources", reply with the list.`,
  "- If the task is impossible or needs clarification, say so in your final text. Don't loop on dead ends.",
].join("\n");

// Appended, never reopened empty: a resumed run adds to the log of the run
// that was cut off.
const appendLog = (line: string): void => {
  try {
    appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // A log line that cannot be written does not stop the agent.
  }
};

appendLog(`[agent-runner] id=${id} pid=${process.pid} starting`);

const model = configuredAgentModel();
const effort = modelEffort(process.env.EDMUND_AGENT_EFFORT ?? process.env.EDMUND_EFFORT);
const backend = backendForModel(model);
const hostAccessFromEnv: HostAccess =
  process.env.EDMUND_HOST_ACCESS === "full" ? "full" : "sandboxed";
const args =
  backend === "codex"
    ? buildCodexExecArgs({
        model,
        effort,
        contextWindowTokens: positiveInt(process.env.EDMUND_CONTEXT_WINDOW_TOKENS),
        systemPrompt,
        mcpConfig,
        guest: false,
        sandboxed: hostAccessFromEnv === "sandboxed",
        ephemeral: true,
        additionalWritableDirs: teamShared ? [resolve(teamShared)] : [],
      })
    : [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "text",
        "--verbose",
        "--permission-mode",
        "bypassPermissions",
        // Same host-access policy as the parent worker: the daemon put the
        // mode in the environment the MCP server (which spawned us) inherits.
        "--disallowedTools",
        disallowedBuiltinTools(hostAccessFromEnv, false),
        "--model",
        model,
        "--effort",
        effort,
        "--mcp-config",
        mcpConfig,
        // Only the file's servers — don't inherit user/project MCP servers.
        "--strict-mcp-config",
        // A sub-agent has the same shell its parent has, so the watch sees
        // its tool calls too. No compaction hook: it has no chat to restore.
        ...isolatedSettingsArgs(
          workerSettings(dataDir, `agent:${id}`, {
            postCompact: false,
          }),
        ),
        ...pluginDirArgs(
          pluginDirsFromEnv(process.env.EDMUND_PLUGIN_DIRS),
          hostAccessFromEnv,
          false,
        ),
        "--append-system-prompt",
        systemPrompt,
      ];

// Started again after being cut off (see the header).
const resumed = process.env.AGENT_RESUMED === "1";
const resumeSession =
  resumed && backend !== "codex" ? process.env.AGENT_RESUME_SESSION?.trim() || null : null;

/** What a resumed conversation is told. Its task is still in its system prompt. */
const RESUME_PROMPT = [
  "You were stopped part-way through this task when the machine or the assistant's service was restarted, and you have now been started again.",
  "Nothing you had running survived: a command that was in flight did not finish, and any background process you started is gone.",
  "Your conversation so far is above and your files are on disk. Check what is already done, then carry on from where you stopped and finish the task.",
  "Your final text is still the deliverable.",
].join(" ");
/** What a task begun again is told, when its conversation could not be continued. */
const BEGUN_AGAIN_NOTE =
  "(An earlier run of this task was cut off by a restart before it finished. Your workspace may already hold work from it: look before redoing anything.)";

/** What the CLI prints when the model it was given does not exist or is not
 *  available to this account. Ten agents failed this way. */
const MODEL_UNAVAILABLE = /There's an issue with the selected model/;

let lastAssistantText = "";
/** Whether the CLI process now running has said anything as the assistant. */
let sawAssistant = false;
let reportedCostUsd: number | null = null;
const runnerStartedAt = Date.now();
// Liveness for the reaper: any CLI output counts. One write per interval.
const HEARTBEAT_EVERY_MS = 10_000;
let lastHeartbeatMs = 0;
const heartbeat = (): void => {
  const now = Date.now();
  if (now - lastHeartbeatMs < HEARTBEAT_EVERY_MS) return;
  lastHeartbeatMs = now;
  try {
    store.heartbeat(id, now);
  } catch (err) {
    appendLog(`[agent-runner] heartbeat error: ${String(err).slice(0, 200)}`);
  }
};
// Set when SIGTERM arrives, so the CLI's exit that follows is not reported
// as an ordinary finish.
let stopping = false;
let proc: ChildProcess | null = null;

/** Run the CLI once on a prompt, and resolve with its exit code. */
function runCli(cliArgs: string[], prompt: string): Promise<number | null> {
  return new Promise((done) => {
    sawAssistant = false;
    let stdoutBuf = "";
    const child = spawn(backend === "codex" ? codexExecutable() : "claude", cliArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...directClaudeEnv(),
        EDMUND_SESSION_KEY: `agent:${id}`,
        EDMUND_SANDBOX_PATH: resolve(sandbox),
      },
      cwd: resolve(sandbox),
    });
    proc = child;
    child.stdin?.write(prompt);
    child.stdin?.end();
    child.stdout?.on("data", (chunk: Buffer) => {
      heartbeat();
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) readLine(line);
    });
    child.stderr?.on("data", (c: Buffer) => {
      heartbeat();
      appendLog(`[stderr] ${c.toString("utf8").trim()}`);
    });
    child.on("error", (err) => {
      appendLog(`[agent-runner] the CLI could not be started: ${err.message}`);
      done(127);
    });
    child.on("exit", (code) => done(code));
  });
}

function readLine(line: string): void {
  if (!line.trim()) return;
  appendLog(`[stream] ${line.slice(0, 500)}`);
  try {
    const evt = JSON.parse(line) as StreamEvent;
    if (evt.type === "system" && evt.subtype === "init" && typeof evt.session_id === "string") {
      // What a resume of this run will name.
      try {
        store.setCliSession(id, evt.session_id);
      } catch (err) {
        appendLog(`[agent-runner] could not record the session id: ${String(err).slice(0, 200)}`);
      }
    } else if (evt.type === "assistant" && evt.message?.content) {
      sawAssistant = true;
      for (const part of evt.message.content) {
        if (part.type === "text" && typeof part.text === "string") {
          lastAssistantText = part.text;
        }
      }
    } else if (evt.type === "result") {
      if (typeof evt.result === "string") lastAssistantText = evt.result;
      if (typeof evt.total_cost_usd === "number") reportedCostUsd = evt.total_cost_usd;
    } else {
      const codexEvent = parseCodexJsonLine(line);
      if (
        codexEvent?.type === "item.completed" &&
        codexEvent.item?.type === "agent_message" &&
        typeof codexEvent.item.text === "string"
      ) {
        lastAssistantText = codexEvent.item.text;
      }
    }
  } catch {
    // non-JSON line; already logged
  }
}

// The reaper and the cancel tools SIGTERM this runner's process group. Bun's
// default was to die on the spot, so no result file was written and whatever
// the agent had found was lost. Keep it, say why it stopped, and stop the
// CLI. Whoever sent the signal settled the row first and tells the parent.
//
// A signal that arrives with the row still active came from somewhere else:
// the machine shutting down, or `edmund stop` pausing the agents. Until
// 2026-11-29 that settled the run as failed. The run was cut off, not ended,
// so the row is left active and marked, and the next daemon resumes it.
process.on("SIGTERM", () => {
  if (stopping) return;
  stopping = true;
  const row = store.get(id);
  const active = row?.status === "pending" || row?.status === "running";
  if (active) {
    store.markInterrupted(id);
    appendLog("[agent-runner] SIGTERM with the run still active: cut off, to be resumed");
  } else {
    const why = row?.stopReason ?? "stopped by a signal before it finished";
    writeFileSync(resultPath, stoppedResult(why));
    appendLog(`[agent-runner] SIGTERM: ${why}; wrote partial result`);
  }
  try {
    proc?.kill("SIGTERM");
  } catch {}
  process.exit(143);
});

const freshArgs = args;
let exitCode: number | null;
if (resumeSession) {
  appendLog(`[agent-runner] resuming conversation ${resumeSession}`);
  log.info("agent", "resuming a run that was cut off", { id, session: resumeSession });
  exitCode = await runCli(["--resume", resumeSession, ...freshArgs], RESUME_PROMPT);
  if (exitCode !== 0 && !sawAssistant && !stopping) {
    // The conversation is not there to continue (its transcript was removed,
    // or was never written). The workspace is, so the task is begun again.
    appendLog("[agent-runner] the conversation could not be resumed; beginning the task again");
    exitCode = await runCli(freshArgs, `${task}\n\n${BEGUN_AGAIN_NOTE}`);
  }
} else {
  if (resumed) log.info("agent", "beginning again a run that was cut off", { id });
  exitCode = await runCli(freshArgs, resumed ? `${task}\n\n${BEGUN_AGAIN_NOTE}` : task);
}
// A shutdown signals the CLI and this runner together, and the CLI's exit can
// be seen before the runner's own signal is. Settling at once would record a
// run that was cut off as one that failed. The handler above exits when the
// signal lands; whoever pauses the agents marks the row before signalling.
await new Promise((r) => setTimeout(r, 300));
if (!stopping && store.get(id)?.interruptedAt != null) {
  stopping = true;
  appendLog("[agent-runner] the CLI exited on a run marked cut off: left to be resumed");
  process.exit(143);
}
if (!stopping) settle(exitCode);

function settle(code: number | null): void {
  const raw = lastAssistantText.trim();
  const modelUnavailable = MODEL_UNAVAILABLE.test(raw);
  const text = modelUnavailable
    ? `This sub-agent could not start: the configured agent model (${model}) is unavailable to the CLI, which said: "${raw}". Spawning another agent will fail the same way. Do the work yourself, and tell the operator to fix [claude].agent_model in config.toml.`
    : raw || "(agent produced no final text)";
  writeFileSync(resultPath, text);
  const status = code === 0 ? "done" : "failed";
  const settledHere =
    store.finishIfActive(
      id,
      status,
      code,
      modelUnavailable ? `agent model ${model} is unavailable` : null,
    ) !== null;
  // The reaper or a cancel settled the row and signalled the whole group,
  // and the CLI's exit reached this runner before its own SIGTERM did: the
  // handler above never runs. Without its note the parent hears "stopped"
  // and reads a result that looks complete.
  const stoppedBy = settledHere ? null : (store.get(id)?.stopReason ?? null);
  if (stoppedBy) writeFileSync(resultPath, stoppedResult(stoppedBy));
  appendLog(
    `[agent-runner] exit code=${code} status=${status} result_chars=${text.length}${reportedCostUsd !== null ? ` cost_usd=${reportedCostUsd.toFixed(4)}` : ""}${settledHere ? "" : " (already settled elsewhere)"}`,
  );
  // Spend accounting: persist the CLI-reported cost on the agent row and
  // ledger it against the PARENT session (that's the conversation that
  // asked for this work).
  try {
    if (reportedCostUsd !== null) store.setCostUsd(id, reportedCostUsd);
    const agentRow = store.get(id);
    if (agentRow) {
      recordSpend(dataDir, {
        sessionKey: agentRow.parentSessionKey,
        // A page built for an ideation counts against the ideation budget
        // (src/ideation/ideator.ts weeklyIdeationSpend), not as an ordinary agent.
        subsystem: process.env.EDMUND_SPEND_SUBSYSTEM === "ideation" ? "ideation" : "agent",
        model,
        costUsd: reportedCostUsd,
        durMs: Date.now() - runnerStartedAt,
      });
    }
  } catch (err) {
    appendLog(`[agent-runner] spend accounting error: ${String(err).slice(0, 200)}`);
  }

  // Proactive delivery: wake the parent so Edmund relays the result. Only
  // the runner that settled the row reports it (the reaper or a cancel may
  // have got there first), and a team reports once, when it has settled.
  if (settledHere) {
    const agent = store.get(id);
    if (agent) {
      notifyParent({
        store,
        crons: new CronStore(dataDir),
        dataDir,
        agent,
        note: modelUnavailable ? `the configured agent model (${model}) is unavailable` : undefined,
        log: (line) => appendLog(`[agent-runner] ${line}`),
      });
    }
  }

  process.exit(stoppedBy ? 143 : (code ?? 1));
}

/** The result file of an agent stopped before it finished. */
function stoppedResult(why: string): string {
  const partial = lastAssistantText.trim();
  return `${partial ? `${partial}\n\n` : ""}(The agent was ${why}. ${partial ? "What is above is its last output, and may be partial." : "It produced no text before it stopped."})`;
}

function modelEffort(value: string | undefined): ModelEffort {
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

type StreamEvent = {
  type: "assistant" | "user" | "system" | "result" | string;
  subtype?: string;
  session_id?: string;
  message?: { content?: Array<{ type: string; text?: string }> };
  result?: string;
  total_cost_usd?: number;
};

function must(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`[agent-runner] missing env: ${name}`);
    process.exit(2);
  }
  return v;
}

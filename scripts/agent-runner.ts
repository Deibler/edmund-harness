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
 * An agent whose row names an engine (types.ts AgentEngine) runs that
 * engine's CLI instead: the integration that provides it says how
 * (contracts.ts AgentEngineContract), in the conversation's folder, with the
 * brief beside the agent (brief.md) as its rules, and hands back what the run
 * generated before the parent is woken.
 *
 * The parent can message a running agent (agents/inbox.ts). What arrives is
 * delivered when the CLI's current run ends, by carrying its conversation on
 * with the messages; a message marked interrupt stops the current step first.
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
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { followUpPrompt, peekInbox, takeInbox } from "../src/agents/inbox.ts";
import { agentRecorder } from "../src/agents/record.ts";
import {
  agentBriefPath,
  configuredAgentModel,
  notifyParent,
  parentSandboxOf,
} from "../src/agents/spawn.ts";
import { AgentStore } from "../src/agents/store.ts";
import { MODEL_ENGINE } from "../src/agents/types.ts";
import { allowanceForThread, threadTotalsForThread } from "../src/codex/rollout.ts";
import {
  type CodexAgentMessage,
  type CodexJsonEvent,
  buildCodexExecArgs,
  codexExecutable,
  codexThreadTotals,
  codexTurnReply,
  parseCodexJsonLine,
} from "../src/codex/runner.ts";
import { type Config, loadConfig } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { AgentEngineRun } from "../src/integrations/contracts.ts";
import { loadEngine } from "../src/integrations/engines.ts";
import { initRegistryFromConfig } from "../src/integrations/registry.ts";
import { backendForModel } from "../src/model/backend.ts";
import {
  SHORT_CACHE_ENV,
  directClaudeEnv,
  isolatedSettingsArgs,
  workerSettings,
} from "../src/model/direct-env.ts";
import type { ModelEffort } from "../src/model/profile.ts";
import {
  type HostAccess,
  disallowedBuiltinTools,
  pluginDirArgs,
  pluginDirsFromEnv,
} from "../src/security/policy.ts";
import { codexWatchHookArgs, readWatchAddress } from "../src/security/watch/address.ts";
import {
  NO_PLAN_TOKENS,
  type PlanTokens,
  planTokensSince,
  recordSpend,
} from "../src/spend/ledger.ts";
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

const hostAccessFromEnv: HostAccess =
  process.env.EDMUND_HOST_ACCESS === "full" ? "full" : "sandboxed";

// Which CLI runs this agent, from the row, so a run resumed after a restart
// runs on the engine it began on.
const engineName = store.get(id)?.engine ?? MODEL_ENGINE;
const engineRun: AgentEngineRun | null =
  engineName === MODEL_ENGINE ? null : await prepareEngineRun(engineName);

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
  "- Read web pages with web_fetch, not curl or a script: when a site turns it away it tries other readers, and a script stops there. A page it could not read is not to be forced: use another source.",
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

/** For the spend ledger and the log. An engine's CLI reports its own at init. */
let model = engineRun ? engineRun.model : configuredAgentModel();
const effort = modelEffort(process.env.EDMUND_AGENT_EFFORT ?? process.env.EDMUND_EFFORT);
const backend = engineRun ? "engine" : backendForModel(model);
/**
 * The Codex invocation, for a new thread or to carry one on. The thread is
 * kept (not ephemeral): a run that is cut off, or that its parent sends a
 * message, is carried on in it, as a Claude agent's is. Until 2026-12-18 it
 * was thrown away, so on a Codex model a restart began the task again and a
 * message from the parent was never heard.
 */
const codexArgs = (resumeSessionId?: string): string[] =>
  buildCodexExecArgs({
    model,
    effort,
    contextWindowTokens: positiveInt(process.env.EDMUND_CODEX_CONTEXT_WINDOW_TOKENS),
    systemPrompt,
    mcpConfig,
    guest: false,
    sandboxed: hostAccessFromEnv === "sandboxed",
    resumeSessionId,
    additionalWritableDirs: teamShared ? [resolve(teamShared)] : [],
    // A sub-agent has the same shell its parent has, so the watch sees its
    // tool calls too, as it does a Claude sub-agent's (workerSettings below).
    watchHooks: codexWatchHookArgs(readWatchAddress(dataDir), `agent:${id}`),
  });
const args = engineRun
  ? engineRun.args()
  : backend === "codex"
    ? codexArgs()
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
const resumeSession = resumed ? process.env.AGENT_RESUME_SESSION?.trim() || null : null;
/** A conversation this agent was started to carry on (AgentInput.continueSession),
 *  on its first start only: a later one resumes its own. */
const continueSession = !resumed ? process.env.AGENT_CONTINUE_SESSION?.trim() || null : null;
/** Flags that carry the named conversation on. A conversation the other CLI
 *  made cannot be opened ([claude].agent_model changed in between): that run
 *  fails at once and the task is begun fresh, below. */
const resumeArgs = (session: string): string[] =>
  engineRun
    ? engineRun.args(session)
    : backend === "codex"
      ? codexArgs(session)
      : ["--resume", session, ...args];

/** What a resumed conversation is told. Its task is still in its system prompt. */
const RESUME_PROMPT = [
  "You were stopped part-way through this task when the machine or the assistant's service was restarted, and you have now been started again.",
  "Nothing you had running survived: a command that was in flight did not finish, and any background process you started is gone.",
  "Your conversation so far is above and your files are on disk. Check what is already done, then carry on from where you stopped and finish the task.",
  "Your final text is still the deliverable.",
].join(" ");
/** An engine's CLI is given its task as the prompt, not in a system prompt,
 *  so a resumed one is told it again. */
const resumePrompt = engineRun ? `${RESUME_PROMPT}\n\nThe task, again:\n${task}` : RESUME_PROMPT;
/** What a continuation is told when the conversation it was to carry on is gone. */
const NOT_CONTINUED_NOTE =
  "(This was meant to carry on an earlier conversation, which could not be opened. Work from this task and the files already in your working directory.)";
/** At most this many rounds of messages are delivered to one run. */
const MAX_FOLLOW_UPS = 20;
/** What a task begun again is told, when its conversation could not be continued. */
const BEGUN_AGAIN_NOTE =
  "(An earlier run of this task was cut off by a restart before it finished. Your workspace may already hold work from it: look before redoing anything.)";

/** What the CLI prints when the model it was given does not exist or is not
 *  available to this account. Ten agents failed this way. */
const MODEL_UNAVAILABLE =
  /There's an issue with the selected model|model is not supported when using Codex/;

let lastAssistantText = "";
/** What the Codex run now going has written, working notes included. */
let codexMessages: CodexAgentMessage[] = [];
/** What Codex said went wrong, when the run ended on an error and not an answer. */
let codexError: string | null = null;
/** Whether the CLI process now running has said anything as the assistant. */
let sawAssistant = false;
let reportedCostUsd: number | null = null;
// A Codex run is on a plan: what it reports is its thread's running token
// totals, and what the run cost is their rise since it started here.
let codexThread: string | null = null;
let codexTotals: PlanTokens | null = null;
const codexTotalsBefore: PlanTokens | null =
  backend === "codex" && resumeSession ? threadTotalsForThread(resumeSession) : NO_PLAN_TOKENS;
/** The CLI's last error output, for a run that ends with nothing to say. */
let lastStderr = "";
/** The files the engine's run left (finishEngine), once asked. Declared up
 *  here: the run settles in top-level code before the functions below. */
let engineFiles: string[] | null = null;
/** Set when this runner stopped the CLI to deliver a message marked interrupt. */
let interruptedForInbox = false;
const runnerStartedAt = Date.now();
// Liveness for the reaper: any CLI output counts. One write per interval.
const HEARTBEAT_EVERY_MS = 10_000;
/** How often a running CLI's inbox is checked for a message marked interrupt. */
const INBOX_POLL_MS = 2_000;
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
/** For whoever watches it on the website. */
const record = agentRecorder(dirname(logPath));

let proc: ChildProcess | null = null;

/** Run the CLI once on a prompt, and resolve with its exit code. */
function runCli(cliArgs: string[], prompt: string): Promise<number | null> {
  return new Promise((done) => {
    sawAssistant = false;
    codexMessages = [];
    codexError = null;
    let stdoutBuf = "";
    interruptedForInbox = false;
    const cwd = engineRun ? engineRun.cwd : resolve(sandbox);
    const sessionEnv = {
      EDMUND_SESSION_KEY: `agent:${id}`,
      EDMUND_TASK: "",
      EDMUND_SANDBOX_PATH: cwd,
    };
    // An engine's executable was resolved when its run was prepared.
    const child = spawn(
      engineRun ? engineRun.executable : backend === "codex" ? codexExecutable() : "claude",
      cliArgs,
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: engineRun
          ? engineRun.env(process.env, sessionEnv)
          : { ...directClaudeEnv(), ...SHORT_CACHE_ENV, ...sessionEnv },
        cwd,
      },
    );
    proc = child;
    // A message marked interrupt stops the current step (SIGINT keeps the
    // conversation up to its last finished step); it is delivered next.
    const inboxWatch = setInterval(() => {
      if (interruptedForInbox || stopping) return;
      if (peekInbox(sandbox).some((m) => m.interrupt)) {
        interruptedForInbox = true;
        appendLog("[agent-runner] interrupting the CLI to deliver a message");
        try {
          child.kill("SIGINT");
        } catch {}
      }
    }, INBOX_POLL_MS);
    child.on("exit", () => clearInterval(inboxWatch));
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
      const chunk = c.toString("utf8").trim();
      if (chunk) lastStderr = chunk.slice(-500);
      appendLog(`[stderr] ${chunk}`);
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
    record.observe(evt);
    if (engineRun) {
      try {
        engineRun.observe(evt);
      } catch (err) {
        appendLog(`[agent-runner] engine could not read an event: ${String(err).slice(0, 200)}`);
      }
      if (evt.type === "system" && evt.subtype === "init" && typeof evt.model === "string") {
        model = evt.model;
      }
    }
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
    } else if (backend === "codex") {
      readCodexEvent(parseCodexJsonLine(line));
    }
  } catch {
    // non-JSON line; already logged
  }
}

function readCodexEvent(event: CodexJsonEvent | null): void {
  if (!event) return;
  if (event.type === "thread.started" && typeof event.thread_id === "string") {
    // What a resume of this run, or a message from its parent, will name.
    codexThread = event.thread_id;
    try {
      store.setCliSession(id, event.thread_id);
    } catch (err) {
      appendLog(`[agent-runner] could not record the thread id: ${String(err).slice(0, 200)}`);
    }
  } else if (
    event.type === "item.completed" &&
    event.item?.type === "agent_message" &&
    typeof event.item.text === "string"
  ) {
    sawAssistant = true;
    codexMessages.push({ text: event.item.text, phase: event.item.phase });
    // The deliverable is the final answer. A working note stands in only
    // while there is no answer, so a run stopped part-way keeps what it had.
    lastAssistantText = codexTurnReply(codexMessages).reply || event.item.text;
  } else if (event.type === "turn.completed") {
    codexError = null;
    codexTotals =
      codexThreadTotals({
        input_tokens: event.usage?.input_tokens,
        cache_read_input_tokens: event.usage?.cached_input_tokens,
        output_tokens: event.usage?.output_tokens,
      }) ?? codexTotals;
  } else if (event.type === "turn.failed" || event.type === "error") {
    codexError =
      typeof event.error === "string"
        ? event.error
        : (event.error?.message ?? event.message ?? "codex reported an error");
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
    writeFileSync(resultPath, stoppedResult(why) + filesSection(finishEngine()));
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
  exitCode = await runCli(resumeArgs(resumeSession), resumePrompt);
  if (exitCode !== 0 && !sawAssistant && !stopping) {
    // The conversation is not there to continue (its transcript was removed,
    // or was never written). The workspace is, so the task is begun again.
    appendLog("[agent-runner] the conversation could not be resumed; beginning the task again");
    exitCode = await runCli(freshArgs, `${task}\n\n${BEGUN_AGAIN_NOTE}`);
  }
} else if (continueSession) {
  appendLog(`[agent-runner] carrying on conversation ${continueSession}`);
  exitCode = await runCli(resumeArgs(continueSession), task);
  if (exitCode !== 0 && !sawAssistant && !stopping) {
    appendLog("[agent-runner] the conversation could not be carried on; beginning the task fresh");
    exitCode = await runCli(freshArgs, `${task}\n\n${NOT_CONTINUED_NOTE}`);
  }
} else {
  if (resumed) log.info("agent", "beginning again a run that was cut off", { id });
  exitCode = await runCli(freshArgs, resumed ? `${task}\n\n${BEGUN_AGAIN_NOTE}` : task);
}
exitCode = await deliverFollowUps(exitCode);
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
  // A Codex run that fails says why in an error event, not as the assistant.
  const raw = lastAssistantText.trim() || (code !== 0 ? (codexError ?? "").trim() : "");
  const modelUnavailable = MODEL_UNAVAILABLE.test(raw);
  const text = modelUnavailable
    ? `This sub-agent could not start: the configured agent model (${model}) is unavailable to the CLI, which said: "${raw}". Spawning another agent will fail the same way. Do the work yourself, and tell the operator to fix [claude].agent_model in config.toml.`
    : raw ||
      (lastStderr
        ? `(agent produced no final text; the CLI's last error output: ${lastStderr})`
        : "(agent produced no final text)");
  const files = finishEngine();
  // A message that arrived as the run ended was never heard; say so.
  const unheard = takeInbox(sandbox);
  writeFileSync(resultPath, text + filesSection(files));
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
  if (stoppedBy) writeFileSync(resultPath, stoppedResult(stoppedBy) + filesSection(files));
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
        ...(backend === "codex"
          ? {
              planTokens: planTokensSince(codexTotalsBefore, codexTotals),
              planAllowance: codexThread ? allowanceForThread(codexThread) : null,
            }
          : {}),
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
        note: completionNote(modelUnavailable, files, unheard.length),
        log: (line) => appendLog(`[agent-runner] ${line}`),
      });
    }
  }

  process.exit(stoppedBy ? 143 : (code ?? 1));
}

/**
 * Deliver messages that arrived for this agent, by carrying its conversation
 * on with them, until none are left. Returns the last run's exit code.
 */
async function deliverFollowUps(code: number | null): Promise<number | null> {
  let last = code;
  for (let round = 0; round < MAX_FOLLOW_UPS && !stopping; round++) {
    // A run this runner interrupted ended with SIGINT's code on purpose.
    if (last !== 0 && !interruptedForInbox) return last;
    if (peekInbox(sandbox).length === 0) return interruptedForInbox ? 0 : last;
    const session = store.get(id)?.cliSessionId;
    if (!session) {
      appendLog("[agent-runner] messages arrived but this run cannot be carried on; left unheard");
      return last;
    }
    const messages = takeInbox(sandbox);
    appendLog(`[agent-runner] delivering ${messages.length} message(s) from the parent`);
    for (const m of messages) record.told(m.text);
    last = await runCli(resumeArgs(session), followUpPrompt(messages));
  }
  return last;
}

/** What the parent's completion wake-up adds to its standard text. */
function completionNote(
  modelUnavailable: boolean,
  files: readonly string[],
  unheard: number,
): string | undefined {
  const parts: string[] = [];
  if (modelUnavailable) parts.push(`the configured agent model (${model}) is unavailable`);
  if (files.length > 0) {
    parts.push(
      `it generated ${files.length} file${files.length === 1 ? "" : "s"}, already in this conversation's folder: ${files.join(", ")}. Look at each before you send it; send_attachment delivers the ones the person should see`,
    );
  }
  if (unheard > 0) {
    parts.push(
      `${unheard} message${unheard === 1 ? "" : "s"} you sent it arrived as it finished and ${unheard === 1 ? "was" : "were"} not heard`,
    );
  }
  return parts.length > 0 ? parts.join(". ") : undefined;
}

/**
 * Resolve the engine named on the row and prepare its run. An engine that is
 * no longer provided (its integration removed or switched off) cannot run:
 * the agent is settled failed, with a note, and the parent is woken.
 */
async function prepareEngineRun(name: string): Promise<AgentEngineRun> {
  let config: Config | null = null;
  try {
    config = loadConfig(process.env.EDMUND_CONFIG_PATH ?? "");
    initRegistryFromConfig(config);
  } catch (err) {
    appendLog(`[agent-runner] could not read the config: ${String(err).slice(0, 200)}`);
  }
  const engine = config ? await loadEngine(name, config) : null;
  if (!config || !engine) {
    failBeforeStart(
      `the ${name} engine is not available here (its integration is not installed, or is switched off)`,
    );
  }
  const problem = engine.problem(config);
  if (problem) failBeforeStart(`the ${name} engine can't run: ${problem}`);
  const agentSandbox = resolve(sandbox);
  const workspace = parentSandboxOf(agentSandbox);
  let brief: string;
  try {
    brief = readFileSync(agentBriefPath(agentSandbox), "utf8");
  } catch {
    brief = engine.brief({ workspace, skills: [], referenceImages: [] });
  }
  try {
    return engine.prepareRun({
      config,
      agentSandbox,
      workspace,
      brief,
      hostAccess: hostAccessFromEnv,
    });
  } catch (err) {
    failBeforeStart(`the ${name} engine could not prepare the run: ${String(err).slice(0, 300)}`);
  }
}

/** Settle a run that cannot start, tell the parent, and exit. */
function failBeforeStart(why: string): never {
  writeFileSync(resultPath, `This agent could not start: ${why}.`);
  appendLog(`[agent-runner] cannot start: ${why}`);
  if (store.finishIfActive(id, "failed", 1, why) !== null) {
    const agent = store.get(id);
    if (agent) {
      notifyParent({
        store,
        crons: new CronStore(dataDir),
        dataDir,
        agent,
        note: why,
        log: (line) => appendLog(`[agent-runner] ${line}`),
      });
    }
  }
  process.exit(1);
}

/** What the engine's run left for the conversation; asked once. */
function finishEngine(): string[] {
  if (engineFiles) return engineFiles;
  let files: string[] = [];
  if (engineRun) {
    try {
      files = engineRun.collectFiles();
    } catch (err) {
      appendLog(
        `[agent-runner] engine could not hand back its files: ${String(err).slice(0, 200)}`,
      );
    }
  }
  engineFiles = files;
  return files;
}

/** The result file's list of generated files. */
function filesSection(files: readonly string[]): string {
  return files.length > 0
    ? `\n\nGenerated files (already in this conversation's folder):\n${files.map((f) => `- ${f}`).join("\n")}`
    : "";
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
  model?: string;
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

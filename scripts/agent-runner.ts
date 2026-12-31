#!/usr/bin/env bun
/**
 * Worker that wraps a single sub-agent model invocation.
 *
 * Args (via env, since we launch detached):
 *   AGENT_ID, AGENT_SANDBOX, AGENT_RESULT, AGENT_LOG,
 *   EDMUND_DATA_DIR (for agents.db + mcp.json)
 *
 * Lifecycle:
 *   1. Claim the agents row (pending → running, pid=self). A row already
 *      settled (the reaper gave up on a slow start, or a cancel) exits here.
 *   2. Spawn the CLI selected by EDMUND_AGENT_MODEL with the task and where
 *      its job stands, and a focused system prompt (agents/helper-prompt.ts:
 *      the agent is a helper, not Edmund).
 *   3. Pass on what is posted in the job's channel as it works, stream its
 *      output to the log, and stamp a heartbeat on the row so the reaper can
 *      tell quiet from working.
 *   4. Write what it handed in to the result file and settle the row. It is
 *      done only if it called finish_work; one that stopped without is asked
 *      once, and then has failed, with its last words kept. Edmund hears of
 *      either from the job's channel (agents/news.ts). SIGTERM (reaper,
 *      cancel) writes what the agent had so far as a partial result instead.
 *
 * An agent whose row names an engine (types.ts AgentEngine) runs that
 * engine's CLI instead: the integration that provides it says how
 * (contracts.ts AgentEngineContract), in the conversation's folder, with the
 * brief beside the agent (brief.md) as its rules, and hands back what the run
 * generated. It has none of our tools, so its clean exit hands its work in.
 *
 * A helper that is a copy of the conversation (agents/copy.ts) runs what that
 * conversation runs, on a fork of it and in its folder, with a helper's tools.
 *
 * A Claude helper hears a post at its next step (agents/live-input.ts). A
 * Codex one hears it at its next step through the watch's hook
 * (src/watch/server.ts), an engine when its current run ends, and both hear
 * an urgent one by being stopped and carried on with it.
 *
 * A run can be cut off without being ended: the machine shuts down, or
 * `edmund stop` pauses it. Nobody settled the row then, so this runner leaves
 * it active and marked, and the next daemon starts a runner for it again
 * (src/agents/resume.ts) with AGENT_RESUMED=1 and, when the CLI had named its
 * conversation, AGENT_RESUME_SESSION: the same conversation is continued
 * rather than the task begun again. A helper that had ended and that Edmund
 * has more for is started the same way, with AGENT_MORE=1 instead.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { postAsHelper } from "../src/agents/channel.ts";
import { copyArgs, copyModel, costCarried, readCopy } from "../src/agents/copy.ts";
import { startAgainIfSpokenTo } from "../src/agents/direct.ts";
import { Feed } from "../src/agents/feed.ts";
import {
  BEGUN_AGAIN_NOTE,
  HAND_IN_PROMPT,
  MORE_PROMPT,
  NOT_CONTINUED_NOTE,
  RESUME_PROMPT,
  STEP_STOPPED_PROMPT,
  firstPrompt,
  helperSystemPrompt,
} from "../src/agents/helper-prompt.ts";
import { JobStore } from "../src/agents/job-store.ts";
import { LiveInput } from "../src/agents/live-input.ts";
import { agentRecorder } from "../src/agents/record.ts";
import {
  agentBriefPath,
  configuredAgentModel,
  parentSandboxOf,
  settled,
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
import type { ModelEffort } from "../src/config/schema/models.ts";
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
import { helperMcpConfig } from "../src/model/mcp-config.ts";
import {
  type HostAccess,
  disallowedBuiltinTools,
  parseSessionTier,
  pluginDirArgs,
  pluginDirsFromEnv,
} from "../src/security/policy.ts";
import { codexWatchHookArgs, readWatchAddress } from "../src/security/watch/address.ts";
import {
  NO_PLAN_TOKENS,
  type PlanTokens,
  planTokensSince,
  recordSpend,
  resumedRunSpend,
} from "../src/spend/ledger.ts";
import { every } from "../src/util/every.ts";
import { installLogSinkFromEnv } from "../src/util/log-sink.ts";
import { log } from "../src/util/log.ts";

const id = must("AGENT_ID");
const sandbox = must("AGENT_SANDBOX");
const resultPath = must("AGENT_RESULT");
const logPath = must("AGENT_LOG");
const dataDir = must("EDMUND_DATA_DIR");

// Mirror this subprocess's console output into daemon.log so agent
// lifecycle shows up in the shared audit trail (the per-agent agent.log
// still captures the full stream; this just surfaces lifecycle hits).
installLogSinkFromEnv(`agent[${id}] `, { session: `agent:${id}` });
// Appended, never reopened empty: a resumed run adds to the log of the run
// that was cut off. Up here, because a run that cannot start says why in it.
const appendLog = (line: string): void => {
  try {
    appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // A log line that cannot be written does not stop the agent.
  }
};

const store = new AgentStore(dataDir);
if (!store.claimRunning(id, process.pid)) {
  log.info("agent", "row already settled before start; not running", { id });
  process.exit(0);
}
const helper = store.get(id)!;
const task = helper.task;
log.info("agent", "runner starting", { id, name: helper.name, task: task.slice(0, 120) });
const jobs = new JobStore(store);
const job = helper.teamId ? jobs.get(helper.teamId) : null;
/** What it has not read in its job's channel. */
const feed = job ? new Feed(jobs, job.id, id) : null;
const handedIn = (): boolean => store.get(id)?.reportSeq != null;

const hostAccessFromEnv: HostAccess =
  process.env.EDMUND_HOST_ACCESS === "full" ? "full" : "sandboxed";

// Which CLI runs this agent, from the row, so a run resumed after a restart
// runs on the engine it began on.
const engineName = helper.engine;
const engineRun: AgentEngineRun | null =
  engineName === MODEL_ENGINE ? null : await prepareEngineRun(engineName);

/** Set when it carries on a copy of the conversation that started it. */
const copy = helper.copy ? readCopy(resolve(sandbox)) : null;
if (helper.copy && !copy)
  failBeforeStart("the copy of the conversation it was to start from is gone");

const mcpConfig = helperMcpConfig(dataDir, parseSessionTier(process.env.EDMUND_SESSION_TIER));
const teamShared = process.env.AGENT_TEAM_SHARED;
const systemPrompt = helperSystemPrompt(helper, job, teamShared);
/** What was said and settled where the work came from (mcp/tools/helper-background.ts). */
const background =
  !engineRun && existsSync(agentBriefPath(resolve(sandbox)))
    ? readFileSync(agentBriefPath(resolve(sandbox)), "utf8")
    : "";

appendLog(`[agent-runner] id=${id} pid=${process.pid} starting`);

/** For the spend ledger and the log. An engine's CLI reports its own at init. */
let model = engineRun ? engineRun.model : copy ? copyModel(copy) : configuredAgentModel();
const effort = modelEffort(process.env.EDMUND_AGENT_EFFORT ?? process.env.EDMUND_EFFORT);
const backend = engineRun ? "engine" : copy ? "claude" : backendForModel(model);
/** What a copy had cost before it was one: the CLI counts on from there. */
const carriedUsd = copy ? costCarried(copy) : undefined;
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
/** The settings of a helper's own process. It has the same shell its parent has,
 *  so the watch sees its tool calls too. No compaction hook: it has no chat to
 *  restore. */
const ownSettings = isolatedSettingsArgs(
  workerSettings(dataDir, `agent:${id}`, { postCompact: false }),
);
const args = engineRun
  ? engineRun.args()
  : backend === "codex"
    ? codexArgs()
    : copy
      ? copyArgs(copy, ["--mcp-config", mcpConfig, ...ownSettings])
      : [
          "-p",
          "--output-format",
          "stream-json",
          // Its input stays open: posts in the channel reach it as it works
          // (agents/live-input.ts).
          "--input-format",
          "stream-json",
          "--replay-user-messages",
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
          ...ownSettings,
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
/** It had ended, and Edmund has more for it (store.reopen). */
const more = process.env.AGENT_MORE === "1";
const resumeSession = resumed || more ? process.env.AGENT_RESUME_SESSION?.trim() || null : null;
/** A conversation this agent was started to carry on (AgentInput.continueSession),
 *  on its first start only: a later one resumes its own. */
const continueSession =
  !resumed && !more ? process.env.AGENT_CONTINUE_SESSION?.trim() || null : null;
/** Flags that carry the named conversation on. A conversation the other CLI
 *  made cannot be opened ([claude].agent_model changed in between): that run
 *  fails at once and the task is begun fresh, below. */
const resumeArgs = (session: string): string[] =>
  engineRun
    ? engineRun.args(session)
    : backend === "codex"
      ? codexArgs(session)
      : ["--resume", session, ...args];

/** An engine's CLI is given its task as the prompt, not in a system prompt,
 *  so a resumed one is told it again. */
const resumePrompt = engineRun
  ? `${RESUME_PROMPT}\n\nThe task, again:\n${task}`
  : more
    ? MORE_PROMPT
    : RESUME_PROMPT;
/** At most this many rounds of posts are delivered to a CLI that takes one prompt. */
const MAX_FOLLOW_UPS = 20;

/** What the CLI prints when the model it was given does not exist or is not
 *  available to this account. Ten agents failed this way. */
const MODEL_UNAVAILABLE =
  /There's an issue with the selected model|model is not supported when using Codex/;

let lastAssistantText = "";
/** What the Codex run now going has written, working notes included. */
let codexMessages: CodexAgentMessage[] = [];
/** What the CLI said went wrong, when the run ended on an error. */
let runError: string | null = null;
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
/** Set when this runner stopped a CLI that takes one prompt, for an urgent post. */
let interruptedForPost = false;
const runnerStartedAt = Date.now();
// Liveness for the reaper: any CLI output counts. One write per interval.
const HEARTBEAT_EVERY_MS = 10_000;
/** How often a running helper's channel is looked at. */
const CHANNEL_POLL_MS = 1_000;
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
/** The open input of the Claude run now going. */
let live: LiveInput | null = null;
/** What a CLI that takes one prompt was given to read, until it answers. */
let givenTo = 0;

/** The CLI said our tool server did not come up. Without it a helper can work
 *  and cannot post, ask or hand anything in. */
let toolsMissing = false;
const HARNESS_SERVER = "edmund-harness";

/** Run the CLI on a prompt, and resolve with its exit code. `upTo` is how far
 *  in the channel the prompt reads. */
async function runCli(cliArgs: string[], prompt: string, upTo = 0): Promise<number | null> {
  const code = await runOnce(cliArgs, prompt, upTo);
  if (!toolsMissing || sawAssistant || stopping) return code;
  appendLog("[agent-runner] its tools did not load; starting the CLI once more");
  return runOnce(cliArgs, prompt, upTo);
}

function runOnce(cliArgs: string[], prompt: string, upTo: number): Promise<number | null> {
  return new Promise((done) => {
    sawAssistant = false;
    codexMessages = [];
    runError = null;
    let stdoutBuf = "";
    interruptedForPost = false;
    // A conversation is found by the folder it was had in, so a copy works there.
    const cwd = engineRun ? engineRun.cwd : copy ? copy.cwd : resolve(sandbox);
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
    // A CLI that dies with a message half written to it is its exit's to report.
    child.stdin?.on("error", (err) => appendLog(`[agent-runner] input: ${err.message}`));
    let watch: ReturnType<typeof setInterval>;
    if (backend === "claude") {
      const input = new LiveInput(
        (line) => child.stdin?.write(line),
        () => child.stdin?.end(),
        feed,
        handedIn,
        (what) => appendLog(`[agent-runner] ${what}`),
      );
      live = input;
      input.send(prompt, upTo);
      watch = every(CHANNEL_POLL_MS, "hand in what was posted", () => input.poll());
    } else {
      live = null;
      givenTo = upTo;
      child.stdin?.write(prompt);
      child.stdin?.end();
      // An urgent post stops the current step (SIGINT keeps the conversation
      // up to its last finished step); it is delivered next.
      watch = every(CHANNEL_POLL_MS, "look for an urgent post", () => {
        if (interruptedForPost || stopping || !feed?.next({ after: givenTo })?.urgent) return;
        interruptedForPost = true;
        appendLog("[agent-runner] interrupting the CLI to deliver an urgent post");
        try {
          child.kill("SIGINT");
        } catch {}
      });
    }
    child.on("exit", () => clearInterval(watch));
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
      clearInterval(watch);
      lastStderr = `the CLI could not be started: ${err.message}`;
      appendLog(`[agent-runner] ${lastStderr}`);
      done(127);
    });
    child.on("exit", (code) => done(code));
  });
}

/** The model has begun to answer: it has what its prompt told it. */
function answered(): void {
  sawAssistant = true;
  if (givenTo > 0) feed?.seen(givenTo);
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
      toolsMissing =
        evt.mcp_servers?.some((s) => s.name === HARNESS_SERVER && s.status === "failed") ?? false;
      if (toolsMissing && !sawAssistant) proc?.kill("SIGTERM");
    } else if (evt.type === "user" && evt.isReplay && evt.uuid) {
      live?.taken(evt.uuid);
    } else if (evt.type === "assistant" && evt.message?.content) {
      answered();
      for (const part of evt.message.content) {
        if (part.type === "text" && typeof part.text === "string") {
          lastAssistantText = part.text;
        }
      }
    } else if (evt.type === "result") {
      if (typeof evt.result === "string") lastAssistantText = evt.result;
      if (typeof evt.total_cost_usd === "number") reportedCostUsd = evt.total_cost_usd;
      runError = evt.is_error ? (evt.result ?? evt.subtype ?? "the CLI reported an error") : null;
      live?.turnEnded(evt.is_error === true);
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
    answered();
    codexMessages.push({ text: event.item.text, phase: event.item.phase });
    // The deliverable is the final answer. A working note stands in only
    // while there is no answer, so a run stopped part-way keeps what it had.
    lastAssistantText = codexTurnReply(codexMessages).reply || event.item.text;
  } else if (event.type === "turn.completed") {
    runError = null;
    codexTotals =
      codexThreadTotals({
        input_tokens: event.usage?.input_tokens,
        cache_read_input_tokens: event.usage?.cached_input_tokens,
        output_tokens: event.usage?.output_tokens,
      }) ?? codexTotals;
  } else if (event.type === "turn.failed" || event.type === "error") {
    runError =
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
  if (store.markInterrupted(id, process.pid)) {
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

// Anything nobody caught used to end the runner and leave its row active, so
// whoever asked for the work heard nothing until the reaper's limit.
const crashed = (err: unknown) => {
  if (stopping) return;
  stopping = true;
  const why = err instanceof Error ? (err.stack ?? err.message) : String(err);
  log.error("agent-runner", "the runner failed; its run is settled as failed", {
    id,
    err: why.slice(0, 600),
  });
  try {
    proc?.kill("SIGTERM");
  } catch {}
  try {
    runError ??= `the runner failed: ${why.split("\n")[0]}`;
    settle(1);
  } catch {}
  process.exit(1);
};
process.on("uncaughtException", crashed);
process.on("unhandledRejection", crashed);

/** A prompt with what came in the channel meanwhile, and how far it reads. */
function withUnread(prompt: string): [string, number] {
  const unread = feed?.next();
  return unread ? [`${prompt}\n\n${unread.text}`, unread.upTo] : [prompt, 0];
}
/** Begin the task: it, what lies behind it, and where the job stands. */
function begin(note = ""): Promise<number | null> {
  const upTo = job ? jobs.lastSeq(job.id) : 0;
  const prompt = firstPrompt(jobs, helper, job, { background, sharedDir: teamShared });
  const from = copy ? ["--resume", copy.session, "--fork-session", ...args] : args;
  return runCli(from, prompt + (note && `\n\n${note}`), upTo);
}

let exitCode: number | null;
if (resumeSession) {
  appendLog(`[agent-runner] resuming conversation ${resumeSession}`);
  log.info("agent", more ? "taking up a helper's work again" : "resuming a run that was cut off", {
    id,
    session: resumeSession,
  });
  exitCode = await runCli(resumeArgs(resumeSession), ...withUnread(resumePrompt));
  if (exitCode !== 0 && !sawAssistant && !toolsMissing && !stopping) {
    // The conversation is not there to continue (its transcript was removed,
    // or was never written). The workspace is, so the task is begun again.
    appendLog("[agent-runner] the conversation could not be resumed; beginning the task again");
    exitCode = await begin(more ? NOT_CONTINUED_NOTE : BEGUN_AGAIN_NOTE);
  }
} else if (continueSession) {
  appendLog(`[agent-runner] carrying on conversation ${continueSession}`);
  exitCode = await runCli(resumeArgs(continueSession), ...withUnread(task));
  if (exitCode !== 0 && !sawAssistant && !toolsMissing && !stopping) {
    appendLog("[agent-runner] the conversation could not be carried on; beginning the task fresh");
    exitCode = await begin(NOT_CONTINUED_NOTE);
  }
} else {
  if (resumed) log.info("agent", "beginning again a run that was cut off", { id });
  exitCode = await begin(resumed ? BEGUN_AGAIN_NOTE : "");
}
if (backend !== "claude") exitCode = await deliverFollowUps(exitCode);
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

/**
 * The run is over. Only `finish_work` makes it done: a helper that ended any
 * other way did not hand its work in, however finished its words read. An
 * engine's CLI has no tools of ours, so its exit is what says so for it.
 */
function settle(code: number | null): void {
  const files = finishEngine();
  const words = lastAssistantText.trim();
  if (engineRun && code === 0 && words && !handedIn()) {
    postAsHelper(jobs, helper, {
      kind: "done",
      body: { result: words, files, unchecked: "it cannot say; look the work over" },
    });
  }
  const seq = store.get(id)?.reportSeq;
  const report = seq ? jobs.getPost(seq) : null;
  const result = report?.kind === "done" ? report.body.result : words;
  writeFileSync(resultPath, (result || "(it left no words)") + filesSection(files));
  const why = report ? null : whyNot(code, runError ?? "");
  const settledHere = store.immediate(() => {
    // Only from `running`: one that was stopped and given more to do since is
    // waiting for its next runner.
    if (!store.finishIfActive(id, report ? "done" : "failed", code, why, "running")) return false;
    if (report && startAgainIfSpokenTo(jobs, helper)) {
      appendLog("[agent-runner] Edmund wrote as it ended; it goes on with that");
    }
    return true;
  });
  // The reaper or a cancel settled the row and signalled the whole group,
  // and the CLI's exit reached this runner before its own SIGTERM did: the
  // handler above never runs.
  const stoppedBy = settledHere ? null : (store.get(id)?.stopReason ?? null);
  if (stoppedBy) writeFileSync(resultPath, stoppedResult(stoppedBy) + filesSection(files));
  appendLog(
    `[agent-runner] exit code=${code} ${report ? "work handed in" : `failed: ${why}`}${reportedCostUsd !== null ? ` cost_usd=${reportedCostUsd.toFixed(4)}` : ""}${settledHere ? "" : " (already settled elsewhere)"}`,
  );
  bookSpend();
  if (settledHere) settled(store, dataDir, id);
  process.exit(stoppedBy ? 143 : report ? 0 : (code ?? 1) || 1);
}

/** Why a run that handed nothing in ended. */
function whyNot(code: number | null, said: string): string {
  if (toolsMissing) {
    return "its tool server did not start, so it could not post, ask or hand anything in. That is a fault here and not in the task: do the work yourself, and tell the operator";
  }
  if (MODEL_UNAVAILABLE.test(said || lastAssistantText)) {
    return `the configured agent model (${model}) is unavailable to the CLI, and another helper would fail the same way: do the work yourself, and tell the operator to fix [claude].agent_model in config.toml. It said: ${(said || lastAssistantText).slice(0, 300)}`;
  }
  if (said) return `its CLI reported: ${said.slice(0, 300)}`;
  if (code !== 0) return `its CLI exited with ${code}${lastStderr ? `: ${lastStderr}` : ""}`;
  return "it ended without reporting: it never called finish_work, and was asked to once";
}

/** The run's cost, against the conversation that asked for the work. */
function bookSpend(): void {
  try {
    if (reportedCostUsd !== null) store.setCostUsd(id, reportedCostUsd);
    recordSpend(dataDir, {
      sessionKey: helper.parentSessionKey,
      // A page built for an ideation counts against the ideation budget
      // (src/ideation/ideator.ts weeklyIdeationSpend), not as an ordinary agent.
      subsystem: job?.quiet ? "ideation" : "agent",
      model,
      costUsd: reportedCostUsd,
      // Claude reports what its conversation has cost since it began, so a run
      // that carried one on is booked by the rise.
      ...(backend === "claude" && reportedCostUsd !== null
        ? resumedRunSpend({
            ok: true,
            totalCostUsd: reportedCostUsd,
            claudeSessionId: store.get(id)?.cliSessionId ?? undefined,
            resumedProcess: Boolean(resumeSession ?? continueSession),
            carriedUsd,
          })
        : {}),
      ...(backend === "codex"
        ? {
            planTokens: planTokensSince(codexTotalsBefore, codexTotals),
            planAllowance: codexThread ? allowanceForThread(codexThread) : null,
          }
        : {}),
      durMs: Date.now() - runnerStartedAt,
    });
  } catch (err) {
    appendLog(`[agent-runner] spend accounting error: ${String(err).slice(0, 200)}`);
  }
}

/**
 * For a CLI that takes one prompt and nothing after it: pass on what came in
 * the channel by carrying its conversation on, until nothing is left, and ask
 * once for work that was not handed in. Returns the last run's exit code.
 */
async function deliverFollowUps(code: number | null): Promise<number | null> {
  let last = code;
  let asked = false;
  for (let round = 0; round < MAX_FOLLOW_UPS && !stopping; round++) {
    // A run this runner interrupted ended with SIGINT's code on purpose.
    if (last !== 0 && !interruptedForPost) return last;
    // An engine's last words are its result, so its end is not talked past.
    const unread = feed?.next({ onlyMine: handedIn() || engineRun !== null }) ?? null;
    // The watch's answer handed the urgent post over just as this runner
    // stopped the step for it: it has been read, and the work goes on.
    const stoppedAfterRead = interruptedForPost && !unread && !handedIn();
    const ask = !unread && !stoppedAfterRead && !engineRun && !handedIn() && !asked;
    if (!unread && !ask && !stoppedAfterRead) return interruptedForPost ? 0 : last;
    const session = store.get(id)?.cliSessionId;
    if (!session) {
      appendLog("[agent-runner] this run cannot be carried on; what came is left unread");
      return last;
    }
    if (ask) asked = true;
    if (unread) appendLog(`[agent-runner] passing on ${unread.count} post(s)`);
    const say = unread?.text ?? (stoppedAfterRead ? STEP_STOPPED_PROMPT : HAND_IN_PROMPT);
    last = await runCli(resumeArgs(session), say, unread?.upTo ?? 0);
  }
  return last;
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

/** Settle a run that cannot start, and exit. */
function failBeforeStart(why: string): never {
  writeFileSync(resultPath, `This agent could not start: ${why}.`);
  appendLog(`[agent-runner] cannot start: ${why}`);
  if (store.finishIfActive(id, "failed", 1, why) !== null) settled(store, dataDir, id);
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
  is_error?: boolean;
  total_cost_usd?: number;
  uuid?: string;
  /** The CLI repeating back a message it was sent. */
  isReplay?: boolean;
  /** On `init`: how each tool server came up. */
  mcp_servers?: Array<{ name: string; status: string }>;
};

function must(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`[agent-runner] missing env: ${name}`);
    process.exit(2);
  }
  return v;
}

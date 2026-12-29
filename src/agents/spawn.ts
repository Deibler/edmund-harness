import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { settleIdeationBuild } from "../ideation/settle.ts";
import { directClaudeEnv } from "../model/direct-env.ts";
import { genId } from "../util/ids.ts";
import { hasRoom, isWaiting, maxRunningFromEnv } from "./capacity.ts";
import { writeCopy } from "./copy.ts";
import { JobStore } from "./job-store.ts";
import type { Job, Stopper } from "./job-types.ts";
import type { AgentStore } from "./store.ts";
import { type Agent, type AgentInput, MODEL_ENGINE } from "./types.ts";

/** One that never claimed `running` after this long had a spawn failure.
 *  60s, not 10: bun + CLI cold start runs long on a loaded machine. */
export const PENDING_STALE_MS = 60_000;

/**
 * Spawn a detached model worker for a sub-agent. Returns immediately
 * with the Agent row; the worker writes to the agents table as it runs.
 *
 * Runner script path is anchored to this file's location so the caller's
 * cwd doesn't matter (MCP tool calls run with cwd=sandbox).
 */

const RUNNER_SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "scripts",
  "agent-runner.ts",
);

/**
 * The environment a sub-agent's runner starts from, for a parent session.
 * It carries the agent settings the runner reads (EDMUND_AGENT_MODEL,
 * EDMUND_PLUGIN_DIRS, EDMUND_HOST_ACCESS) and the host-access filtering of
 * the parent's tool env. The MCP server and the runner already run in that
 * env, so their own is the default; the daemon's is not (toolEnv sets those
 * for MCP children only), so the daemon passes toolEnv for the parent.
 */
export type LaunchEnvFor = (
  parentSessionKey: string,
  parentSandbox: string,
) => Record<string, string>;

/** For a caller that runs in the conversation's own tool server, and so has its
 *  settings. Anything in the daemon passes toolEnv (model/mcp-config.ts); there
 *  is no default, because the one that forgot ran its helper on none of them. */
export const ownEnv: LaunchEnvFor = () => directClaudeEnv();

/** Start one helper: on the job it names, or on a job of its own. */
export function spawnAgent(
  store: AgentStore,
  dataDir: string,
  parentSandbox: string,
  input: AgentInput,
  launchEnv: LaunchEnvFor,
): Agent {
  return spawnHelpers(store, dataDir, parentSandbox, [input], launchEnv)[0]!;
}

/**
 * Start helpers together. They are counted and put on record in one step: two
 * conversations at once would otherwise see the same free place, and a job
 * could be seen with its first helper finished and its second not there yet.
 * `alongside` is in the same step: what they are to wait for (triggers.ts).
 */
export function spawnHelpers(
  store: AgentStore,
  dataDir: string,
  parentSandbox: string,
  inputs: AgentInput[],
  launchEnv: LaunchEnvFor,
  alongside: () => void = () => {},
): Agent[] {
  const jobs = new JobStore(store);
  const reserved = store.immediate(() => {
    const rows = inputs.map((input) => {
      const env = launchEnv(input.parentSessionKey, parentSandbox);
      const model = (input.engine ?? MODEL_ENGINE) === MODEL_ENGINE;
      const waiting = model && !hasRoom(store, maxRunningFromEnv(env));
      const job = jobFor(jobs, input);
      const name = uniqueName(jobs, job.id, input.name ?? input.title ?? input.role ?? "Helper");
      const agent = reserveAgent(
        store,
        parentSandbox,
        { ...input, name, teamId: job.id, waiting },
        env,
      );
      return { agent, input, env };
    });
    alongside();
    return rows;
  });
  for (const { agent, input, env } of reserved) {
    if (isWaiting(agent)) {
      const what = agent.heldAt === null ? "a place" : "a trigger";
      console.log(`[agents] ${agent.id} waits for ${what} task="${agent.task.slice(0, 80)}"`);
      continue;
    }
    // A continuation carries on the CLI's conversation with the new task as
    // its next prompt. Its row already holds that conversation's id, so a run
    // a restart cuts off is resumed in it like any other (relaunchAgent).
    const launch = input.continueSession
      ? { ...env, AGENT_CONTINUE_SESSION: input.continueSession }
      : env;
    launchAgent(store, dataDir, agent, launch);
  }
  return reserved.map((r) => r.agent);
}

/** The job a helper is for, open again if it had ended. */
function jobFor(jobs: JobStore, input: AgentInput): Job {
  if (input.teamId) {
    const job = jobs.get(input.teamId);
    if (!job) throw new Error(`no such job: ${input.teamId}`);
    jobs.reopen(job.id);
    return job;
  }
  const words = input.task.replace(/\s+/g, " ").trim();
  return jobs.create({
    sessionKey: input.parentSessionKey,
    title: input.title?.trim() || (words.length > 60 ? `${words.slice(0, 59).trimEnd()}…` : words),
    // A page built unasked for someone is given to them another way (settled).
    quiet: input.quiet,
  });
}

/** The channel and the person tell helpers apart by name, so no two share one. */
function uniqueName(jobs: JobStore, jobId: string, wanted: string): string {
  const name = wanted.replace(/\s+/g, " ").trim().slice(0, 40) || "Helper";
  const taken = new Set(jobs.agents.listTeam(jobId).map((a) => a.name?.toLowerCase()));
  let n = 1;
  while (taken.has((n === 1 ? name : `${name} ${n}`).toLowerCase())) n++;
  return n === 1 ? name : `${name} ${n}`;
}

/** Where the helpers of a job leave files for each other. */
function sharedDirOf(agentSandbox: string, jobId: string): string {
  return join(parentSandboxOf(agentSandbox), "teams", jobId, "shared");
}

/** An agent's standing instructions beyond its task (AgentInput.brief). */
export function agentBriefPath(agentSandbox: string): string {
  return join(agentSandbox, "brief.md");
}

/** The conversation's workspace an agent's own folder sits in:
 *  `<parent sandbox>/agents/<id>` (see reserveAgent). */
export function parentSandboxOf(agentSandbox: string): string {
  return dirname(dirname(agentSandbox));
}

/** Create the pending row (and its sandbox) for an agent about to launch. */
function reserveAgent(
  store: AgentStore,
  parentSandbox: string,
  input: AgentInput,
  env: Record<string, string>,
): Agent {
  // The agent model is not what runs an engine's agent, or a copy.
  if ((input.engine ?? MODEL_ENGINE) === MODEL_ENGINE && !input.copyOf) {
    const model = configuredAgentModel(env);
    const problem = agentModelProblem(model);
    if (problem) {
      throw new Error(
        `sub-agents can't start: [claude].agent_model is "${model}" and ${problem}. Do this work yourself in this turn, and tell the operator to fix agent_model in config.toml.`,
      );
    }
  }
  const id = genId("agent");
  const agentDir = join(parentSandbox, "agents", id);
  mkdirSync(agentDir, { recursive: true });
  if (input.brief) writeFileSync(agentBriefPath(agentDir), input.brief);
  if (input.copyOf) writeCopy(agentDir, input.copyOf);
  return store.create(input, {
    id,
    sandboxPath: agentDir,
    resultPath: join(agentDir, "result.md"),
    logPath: join(agentDir, "agent.log"),
  });
}

/** Start the detached runner for a reserved row. */
function launchAgent(
  store: AgentStore,
  dataDir: string,
  agent: Agent,
  baseEnv: Record<string, string>,
): void {
  const shared = agent.teamId ? sharedDirOf(agent.sandboxPath, agent.teamId) : null;
  if (shared) mkdirSync(shared, { recursive: true });
  const env: Record<string, string> = {
    ...baseEnv,
    AGENT_ID: agent.id,
    AGENT_SANDBOX: agent.sandboxPath,
    AGENT_RESULT: agent.resultPath,
    AGENT_LOG: agent.logPath,
    EDMUND_DATA_DIR: resolve(dataDir),
    // The runner logs beside the daemon (log-sink.ts).
    ...(process.env.EDMUND_LOGS_DIR ? { EDMUND_LOGS_DIR: process.env.EDMUND_LOGS_DIR } : {}),
  };
  if (shared) env.AGENT_TEAM_SHARED = shared;

  const child = spawn("bun", [RUNNER_SCRIPT], {
    env,
    detached: true,
    stdio: "ignore",
  });

  child.on("error", (err) => {
    console.error(`[agents] spawn error for ${agent.id}: ${err.message}`);
    markFailed(store, dataDir, agent.id, `it could not be started: ${err.message}`);
  });
  // Whether this start of the run is still the one the row waits for. A run
  // whose runner was killed can be taken back to `pending` by a resume, or by
  // more to do (store.reopen), before this process hears of the death.
  child.on("exit", (code, signal) => {
    if (code === null && signal) {
      const current = store.get(agent.id);
      if (
        current?.status === "pending" &&
        current.resumeCount === agent.resumeCount &&
        current.resumedAt === agent.resumedAt
      ) {
        console.error(`[agents] child for ${agent.id} died via signal=${signal} before starting`);
        markFailed(store, dataDir, agent.id, `it was killed (${signal}) before it started`);
      }
    }
  });
  child.unref();

  console.log(`[agents] spawned ${agent.id} pid=${child.pid} task="${agent.task.slice(0, 80)}"`);
}

/**
 * Start an agent that has been given its place (capacity.ts takeNextInLine),
 * as `spawnAgent` would have.
 */
export function launchFromLine(
  store: AgentStore,
  dataDir: string,
  agent: Agent,
  launchEnv: LaunchEnvFor,
): void {
  const env = launchEnv(agent.parentSessionKey, parentSandboxOf(agent.sandboxPath));
  if (agent.resumedAt !== null) env.AGENT_MORE = "1";
  if (agent.cliSessionId) {
    // Its own conversation when it has run before; otherwise the one it was
    // started to carry on.
    const as = agent.resumedAt !== null ? "AGENT_RESUME_SESSION" : "AGENT_CONTINUE_SESSION";
    env[as] = agent.cliSessionId;
  }
  launchAgent(store, dataDir, agent, env);
}

/**
 * Start a runner again for a run that was cut off (agents/resume.ts). The
 * row was taken back to `pending` by `claimResume`; the runner claims it as a
 * new one does. With the CLI's id for the conversation the runner continues
 * it; without one it begins the task again and says so.
 */
export function relaunchAgent(
  store: AgentStore,
  dataDir: string,
  agent: Agent,
  launchEnv: LaunchEnvFor = ownEnv,
  cliSessionId: string | null = agent.cliSessionId,
): void {
  const parentSandbox = parentSandboxOf(agent.sandboxPath);
  const env: Record<string, string> = {
    ...launchEnv(agent.parentSessionKey, parentSandbox),
    AGENT_RESUMED: "1",
  };
  if (cliSessionId) env.AGENT_RESUME_SESSION = cliSessionId;
  launchAgent(store, dataDir, agent, env);
}

/** A helper that never got going. Its job says so (store.finishIfActive). */
function markFailed(store: AgentStore, dataDir: string, agentId: string, reason: string): void {
  try {
    if (store.finishIfActive(agentId, "failed", null, reason)) settled(store, dataDir, agentId);
  } catch (err) {
    console.error(`[agents] could not mark ${agentId} as failed: ${String(err)}`);
  }
}

/**
 * Call after winning `finishIfActive`. Edmund hears of an ordinary helper from
 * its job's channel (news.ts), whoever settled it. A page built unasked for
 * someone (src/ideation/) is settled here: a failure goes nowhere, and a page
 * that passed its check is offered to him at an hour that person takes messages.
 */
export function settled(store: AgentStore, dataDir: string, agentId: string): void {
  const agent = store.get(agentId);
  try {
    if (agent && settleIdeationBuild(dataDir, agent)) {
      console.log(`[agents] settled ideation build ${agent.id} (${agent.status})`);
    }
  } catch (err) {
    console.error(`[agents] settle error for ${agentId}: ${String(err).slice(0, 200)}`);
  }
}

/**
 * Cancel an agent: settle it as canceled, then stop the process the settle
 * found on the row. Its runner's SIGTERM handler keeps the partial result.
 * False when it had already settled.
 */
export function cancelAgent(store: AgentStore, id: string, reason: string, by: Stopper): boolean {
  const was = store.finishIfActive(id, "canceled", null, reason, undefined, by);
  if (!was) return false;
  if (was.pid) killAgentProcess(was.pid);
  return true;
}

/**
 * Stop a whole job. Returns how many helpers were still going. It ends and
 * they do in one write, so nothing on it starts meanwhile, and Edmund hears of
 * it unless he did it.
 */
export function stopJob(store: AgentStore, jobId: string, reason: string, by: Stopper): number {
  const jobs = new JobStore(store);
  const stopped = store.immediate(() => {
    const ended = jobs.end(jobId, by);
    jobs.endTriggers(jobId);
    const was = store
      .listTeam(jobId)
      .flatMap((a) => store.finishIfActive(a.id, "canceled", null, reason, undefined, by) ?? []);
    if (ended && by !== "edmund") {
      jobs.post({ jobId, author: "harness", kind: "over", body: {} });
    }
    return was;
  });
  for (const { pid } of stopped) if (pid) killAgentProcess(pid);
  return stopped.length;
}

/**
 * Stop an agent's runner and its CLI. The runner is spawned detached, so it
 * leads its own process group and the CLI is in it; signalling the pid alone
 * (what cancel did) left the CLI running. Only the group is signalled: when
 * it is gone (ESRCH) the runner died without settling its row, and the bare
 * pid may since belong to an unrelated process. A pid that is not positive
 * is never signalled (kill(-0) is the caller's own group).
 */
export function killAgentProcess(pid: number): void {
  if (!(pid > 0)) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // ESRCH: nothing of ours left to stop. EPERM: not ours.
  }
}

/**
 * Why a configured sub-agent model cannot work, before any agent is spawned.
 * Ten agents failed at start on a bad agent_model, among them the dotted
 * "claude-sonnet-5.5": every spawn failed the same way and the parent only
 * learned from each failure in turn. Availability is the CLI's to judge (the
 * runner reports that); this catches what is wrong on its face.
 */
export function agentModelProblem(model: string): string | null {
  const name = model.trim();
  if (!name) return "it is empty";
  if (/\s/.test(name)) return "it contains whitespace";
  if (/^claude-.*\d\.\d/.test(name)) {
    return `Claude model ids use hyphens between version numbers ("${name.replace(/(\d)\.(\d)/g, "$1-$2")}")`;
  }
  return null;
}

/** The model a sub-agent runs on: [claude].agent_model, via its launch env. */
export function configuredAgentModel(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.EDMUND_AGENT_MODEL ?? DEFAULT_AGENT_MODEL;
}

const DEFAULT_AGENT_MODEL = "claude-sonnet-5";

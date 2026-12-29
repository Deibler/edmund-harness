import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CronStore } from "../cron/store.ts";
import { settleIdeationBuild } from "../ideation/settle.ts";
import { directClaudeEnv } from "../model/direct-env.ts";
import { genId } from "../util/ids.ts";
import { hasRoom, isWaiting, maxRunningFromEnv } from "./capacity.ts";
import { consumeFollowOnMarker, teamSharedDirFor } from "./follow-on.ts";
import {
  agentCompletionMessage,
  queueCompletionWakeUp,
  teamCompletionMessage,
} from "./messages.ts";
import type { AgentStore } from "./store.ts";
import { type Agent, type AgentInput, MODEL_ENGINE } from "./types.ts";

/** A member that never claimed `running` after this long had a spawn failure.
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

const ownEnv: LaunchEnvFor = () => directClaudeEnv();

export function spawnAgent(
  store: AgentStore,
  dataDir: string,
  parentSandbox: string,
  input: AgentInput,
  teamSharedDir?: string,
  launchEnv: LaunchEnvFor = ownEnv,
): Agent {
  const env = launchEnv(input.parentSessionKey, parentSandbox);
  // Counted and put on record in one step: a team, or two conversations at
  // once, would otherwise all see the same free place.
  const agent = store.immediate(() => {
    const model = (input.engine ?? MODEL_ENGINE) === MODEL_ENGINE;
    const waiting = model && !hasRoom(store, maxRunningFromEnv(env));
    return reserveAgent(store, parentSandbox, { ...input, waiting }, env);
  });
  if (isWaiting(agent)) {
    console.log(`[agents] ${agent.id} waits for a place task="${agent.task.slice(0, 80)}"`);
    return agent;
  }
  // A continuation carries on the CLI's conversation with the new task as
  // its next prompt. Its row already holds that conversation's id, so a run
  // a restart cuts off is resumed in it like any other (relaunchAgent).
  const launch = input.continueSession
    ? { ...env, AGENT_CONTINUE_SESSION: input.continueSession }
    : env;
  launchAgent(store, dataDir, agent, launch, launchEnv, teamSharedDir);
  return agent;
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
  // The agent model is not what runs an engine's agent.
  if ((input.engine ?? MODEL_ENGINE) === MODEL_ENGINE) {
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
  launchEnv: LaunchEnvFor,
  teamSharedDir?: string,
): void {
  const env: Record<string, string> = {
    ...baseEnv,
    AGENT_ID: agent.id,
    AGENT_TASK: agent.task,
    AGENT_SANDBOX: agent.sandboxPath,
    AGENT_RESULT: agent.resultPath,
    AGENT_LOG: agent.logPath,
    EDMUND_DATA_DIR: resolve(dataDir),
    // The runner logs beside the daemon (log-sink.ts).
    ...(process.env.EDMUND_LOGS_DIR ? { EDMUND_LOGS_DIR: process.env.EDMUND_LOGS_DIR } : {}),
  };
  if (teamSharedDir) env.AGENT_TEAM_SHARED = teamSharedDir;
  if (agent.role) env.AGENT_ROLE = agent.role;
  if (agent.teamId) env.AGENT_TEAM_ID = agent.teamId;

  const child = spawn("bun", [RUNNER_SCRIPT], {
    env,
    detached: true,
    stdio: "ignore",
  });

  child.on("error", (err) => {
    console.error(`[agents] spawn error for ${agent.id}: ${err.message}`);
    markFailedAndNotify(store, dataDir, agent.id, `spawn error: ${err.message}`, launchEnv);
  });
  // Which start of the run this is. A run whose runner was killed can be
  // taken back to `pending` by a resume before this process hears of the
  // death: that row is waiting for a later runner, not for this one.
  const launchOf = agent.resumeCount;
  child.on("exit", (code, signal) => {
    if (code === null && signal) {
      const current = store.get(agent.id);
      if (current && current.status === "pending" && current.resumeCount === launchOf) {
        console.error(`[agents] child for ${agent.id} died via signal=${signal} before starting`);
        markFailedAndNotify(
          store,
          dataDir,
          agent.id,
          `child died via signal=${signal} before runner started`,
          launchEnv,
        );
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
  launchAgent(
    store,
    dataDir,
    agent,
    agent.cliSessionId ? { ...env, AGENT_CONTINUE_SESSION: agent.cliSessionId } : env,
    launchEnv,
    agent.teamId ? teamSharedDirFor(agent.sandboxPath, agent.teamId) : undefined,
  );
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
  launchAgent(
    store,
    dataDir,
    agent,
    env,
    launchEnv,
    agent.teamId ? teamSharedDirFor(agent.sandboxPath, agent.teamId) : undefined,
  );
}

export type TeamMember = { role: string; task: string; title?: string };

/**
 * Spawn a coordinated team. All members share a `team_id`, a shared-scratch
 * directory they can read/write, and a team-completion event fires once
 * when the last member settles (done | failed). Individual member
 * completions are silent.
 */
export function spawnTeam(
  store: AgentStore,
  dataDir: string,
  parentSandbox: string,
  parentSessionKey: string,
  members: TeamMember[],
  opts?: {
    /** Pre-reserved team id (genId("team")) so the caller can mkdir the
     *  shared dir and embed its REAL absolute path in member tasks before
     *  spawning (deep_research does this — no placeholder seam). */
    teamId?: string;
  },
): { teamId: string; agents: Agent[]; sharedDir: string } {
  if (members.length === 0) throw new Error("team must have at least one member");
  const teamId = opts?.teamId ?? genId("team");
  const teamDir = join(parentSandbox, "teams", teamId);
  const sharedDir = join(teamDir, "shared");
  mkdirSync(sharedDir, { recursive: true });

  const agents = members.map((m) =>
    spawnAgent(
      store,
      dataDir,
      parentSandbox,
      {
        parentSessionKey,
        task: m.task,
        role: m.role,
        title: m.title,
        teamId,
      },
      sharedDir,
    ),
  );

  console.log(`[agents] spawned team ${teamId} with ${agents.length} members`);
  return { teamId, agents, sharedDir };
}

/**
 * Mark an agent failed AND wake the parent, so Edmund hears about the dead
 * agent instead of silently losing track of it. Spawn failures used to mark
 * the row and never notify: the parent waited for a result that never came.
 */
function markFailedAndNotify(
  store: AgentStore,
  dataDir: string,
  agentId: string,
  reason: string,
  launchEnv: LaunchEnvFor,
): void {
  try {
    if (!store.finishIfActive(agentId, "failed", null, reason)) return;
  } catch (dbErr) {
    console.error(`[agents] failed to mark ${agentId} as failed: ${String(dbErr)}`);
    return;
  }
  const agent = store.get(agentId);
  if (!agent) return;
  notifyParent({ store, crons: new CronStore(dataDir), dataDir, agent, note: reason, launchEnv });
}

/**
 * Tell the parent session an agent settled. Call only after winning
 * `finishIfActive`, so each agent is reported once whichever path settled
 * it (the runner's exit or SIGTERM, the reaper, a spawn failure).
 *
 * A solo agent queues a completion wake-up. A team member settles quietly
 * until the whole team has; then a follow-on marker (deep_research's
 * synthesizer) spawns the next stage, or the one team-done event goes out.
 */
export function notifyParent(args: {
  store: AgentStore;
  crons: Pick<CronStore, "coalesceOnce" | "cancelPokes">;
  dataDir: string;
  agent: Agent;
  note?: string;
  log?: (line: string) => void;
  /** Env a follow-on stage starts from; see LaunchEnvFor. */
  launchEnv?: LaunchEnvFor;
  /** Test seam: runs inside the team decision, once the team is settled. */
  duringTeamDecision?: () => void;
}): void {
  const { store, crons, dataDir, agent } = args;
  const say = args.log ?? ((line: string) => console.log(`[agents] ${line}`));
  const launchEnv = args.launchEnv ?? ownEnv;
  try {
    // A page built unasked for someone (src/ideation/) is not a result to
    // relay: a failure goes nowhere, and a page that passed its check is
    // offered to Edmund at an hour that person accepts messages.
    if (settleIdeationBuild(dataDir, agent)) {
      say(`settled ideation build ${agent.id} (${agent.status}); no completion wake-up`);
      return;
    }
    if (!agent.teamId) {
      const pokes = queueCompletionWakeUp(
        crons,
        agent.parentSessionKey,
        agentCompletionMessage(agent.id, agent.task, agent.status, args.note),
      );
      say(`queued completion wake-up for ${agent.id} (canceled ${pokes} stale poke(s))`);
      return;
    }
    const teamId = agent.teamId;
    const sharedDir = teamSharedDirFor(agent.sandboxPath, teamId);
    // One decision per team, under the write lock. Two members settling at
    // once (in two runner processes) both saw the team settled: one took the
    // follow-on marker and spawned the synthesizer, the other found no
    // marker before the synthesizer's row existed and sent team-done early,
    // and the synthesizer's own result was then never reported. Taking the
    // marker and inserting the follow-on's row, or claiming team-done, in one
    // transaction means the second member sees the synthesizer in flight.
    const decision = store.immediate(() => {
      const neverStarted = store.failStalePending(teamId, PENDING_STALE_MS);
      if (!store.teamFullySettled(teamId)) return { kind: "in-flight", neverStarted } as const;
      args.duringTeamDecision?.();
      const spec = consumeFollowOnMarker(sharedDir);
      if (spec) {
        const env = launchEnv(spec.parentSessionKey, spec.parentSandbox);
        try {
          const followOn = reserveAgent(
            store,
            spec.parentSandbox,
            {
              parentSessionKey: spec.parentSessionKey,
              task: spec.task,
              role: spec.role,
              teamId,
            },
            env,
          );
          return { kind: "follow-on", followOn, env, neverStarted } as const;
        } catch (err) {
          // The team is still done; report what it has rather than hang.
          say(`team ${teamId}: follow-on ${spec.role} could not start: ${String(err)}`);
        }
      }
      const kind = store.claimTeamDone(teamId) ? "team-done" : "reported";
      return { kind, neverStarted } as const;
    });
    if (decision.neverStarted > 0) {
      say(`team ${teamId}: ${decision.neverStarted} member(s) never started, marked failed`);
    }
    if (decision.kind === "in-flight") {
      say(`team ${teamId} still has members in flight`);
    } else if (decision.kind === "follow-on") {
      launchAgent(store, dataDir, decision.followOn, decision.env, launchEnv, sharedDir);
      say(
        `team ${teamId} settled; spawned follow-on ${decision.followOn.role} (${decision.followOn.id})`,
      );
    } else if (decision.kind === "team-done") {
      const pokes = queueCompletionWakeUp(
        crons,
        agent.parentSessionKey,
        teamCompletionMessage(teamId, store),
      );
      say(`team ${teamId} settled; queued team-done (canceled ${pokes} stale poke(s))`);
    }
  } catch (err) {
    console.error(`[agents] notify error for ${agent.id}: ${String(err).slice(0, 200)}`);
  }
}

/**
 * Cancel an agent: settle it as canceled, then stop the process the settle
 * found on the row. Its runner's SIGTERM handler keeps the partial result
 * and does not report it. False when it had already settled.
 */
export function cancelAgent(store: AgentStore, id: string, reason: string): boolean {
  const settled = store.finishIfActive(id, "canceled", null, reason);
  if (!settled) return false;
  if (settled.pid) killAgentProcess(settled.pid);
  return true;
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

import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import type { CronStore } from "../cron/store.ts";
import { isWaiting } from "./capacity.ts";
import {
  type LaunchEnvFor,
  PENDING_STALE_MS,
  killAgentProcess,
  notifyParent,
  relaunchAgent,
} from "./spawn.ts";
import type { AgentStore } from "./store.ts";
import type { Agent } from "./types.ts";

/**
 * A sub-agent that was cut off is started again, in the same conversation.
 *
 * An agent's runner is detached, so a restart of the daemon alone does not
 * touch it. A restart of the machine does, and so does `edmund stop`. Until
 * 2026-11-29 nothing started such a run again: its row stayed `running` with
 * nobody behind it until the reaper failed it for silence a quarter of an hour
 * later, and the parent began the task again from nothing. On 2026-11-28 a
 * reboot cut off a team of six, each 24 to 25 minutes into its work; the
 * parent cancelled all six and started six more.
 *
 * The CLI keeps each agent's conversation on disk, and the runner records its
 * id (`cli_session_id`). So the next daemon, as it boots, finds every active
 * row whose runner is gone and starts a runner for it that continues that
 * conversation (the runner's AGENT_RESUME_SESSION). The agent is told it was
 * cut off and that nothing it had running survived; what it had read, decided
 * and written is still there.
 *
 * Bounded, because a run that is cut off every time it starts would otherwise
 * be started for ever: `MAX_RESUMES` times, and not when it was last heard
 * from more than `RESUME_MAX_AGE_MS` ago. Past either, the run is settled as
 * failed and its parent is told why, as it always was.
 */

/** How many times one run is started again. */
export const MAX_RESUMES = 2;
/** A run last heard from longer ago than this is not picked up unasked. */
export const RESUME_MAX_AGE_MS = 24 * 60 * 60_000;
/** Runners are started this far apart, so a team does not load at once
 *  while the daemon is still booting. */
const STAGGER_MS = 1_000;
const STAGGER_CAP_MS = 20_000;
/**
 * How long a run marked cut off may sit with no runner while the daemon that
 * could have resumed it stays up. A shutdown takes the daemon with it inside
 * this; a runner somebody stopped by hand does not, and that run is settled
 * as stopped, which is what a signal to a runner always meant.
 */
export const INTERRUPTED_GRACE_MS = 2 * 60_000;

/**
 * Whether a runner is behind this pid. Asked of the system, and of the
 * command line too: after a reboot the pid on a row belongs to nobody, or to
 * something else.
 */
export function runnerAlive(pid: number | null): boolean {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return ps.status === 0 && ps.stdout.includes("agent-runner");
}

/**
 * The CLI's id for an agent's conversation, read from its log: for a run
 * started before the id was recorded on the row. The runner logs the CLI's
 * first line, which names the session; a resumed run logs another, so the
 * last one is the one to continue.
 */
export function sessionIdFromLog(logPath: string): string | null {
  try {
    if (statSync(logPath).size > 64 * 1024 * 1024) return null;
    const found = [
      ...readFileSync(logPath, "utf8").matchAll(
        /"subtype":"init"[^\n]{0,400}?"session_id":"([0-9a-f-]{36})"/g,
      ),
    ];
    return found.at(-1)?.[1] ?? null;
  } catch {
    return null;
  }
}

export type ResumeOutcome = {
  /** Started again, in the order their runners start. */
  resumed: Agent[];
  /** Settled as failed instead, with why. */
  gaveUp: Array<{ agent: Agent; reason: string }>;
  /** Still running: their runners outlived the daemon, as they are meant to. */
  alive: number;
};

function hours(ms: number): string {
  const h = ms / 3_600_000;
  return h >= 10 ? `${Math.round(h)} hours` : `${h.toFixed(1)} hours`;
}

/**
 * Called once as the daemon boots, before the reaper's first sweep: start
 * again every run that was cut off.
 */
export function resumeInterruptedAgents(args: {
  store: AgentStore;
  crons: Pick<CronStore, "coalesceOnce" | "cancelPokes">;
  dataDir: string;
  launchEnv?: LaunchEnvFor;
  now?: number;
  /** Test seams. */
  alive?: (pid: number | null) => boolean;
  launch?: (agent: Agent, cliSessionId: string | null) => void;
  staggerMs?: number;
}): ResumeOutcome {
  const { store, crons, dataDir, launchEnv } = args;
  const now = args.now ?? Date.now();
  const alive = args.alive ?? runnerAlive;
  const launch =
    args.launch ??
    ((agent, cliSessionId) => relaunchAgent(store, dataDir, agent, launchEnv, cliSessionId));
  const stagger = args.staggerMs ?? STAGGER_MS;
  const outcome: ResumeOutcome = { resumed: [], gaveUp: [], alive: 0 };

  for (const agent of store.listActive()) {
    // Never started, so nothing was cut off: it still has its place in line.
    if (isWaiting(agent)) continue;
    if (alive(agent.pid)) {
      outcome.alive++;
      continue;
    }
    const since = agent.resumedAt ?? agent.spawnedAt;
    // No runner yet, and young: one is on its way up (a session spawned it a
    // moment ago, or it is a resume this pass has just made).
    if (agent.status === "pending" && now - since < PENDING_STALE_MS) continue;

    const lastHeard = agent.heartbeatAt ?? since;
    const reason =
      agent.resumeCount >= MAX_RESUMES
        ? `cut off by a restart ${agent.resumeCount + 1} times, and not started again after that`
        : now - lastHeard > RESUME_MAX_AGE_MS
          ? `cut off by a shutdown ${hours(now - lastHeard)} ago, too long ago to pick up unasked`
          : null;
    if (reason) {
      if (!store.finishIfActive(agent.id, "failed", null, reason, agent.status)) continue;
      const settled = store.get(agent.id);
      if (!settled) continue;
      outcome.gaveUp.push({ agent: settled, reason });
      notifyParent({ store, crons, dataDir, agent: settled, note: reason, launchEnv });
      continue;
    }

    const cliSessionId = agent.cliSessionId ?? sessionIdFromLog(agent.logPath);
    const claimed = store.claimResume(agent.id, { pid: agent.pid }, now);
    if (!claimed) continue;
    const delay = Math.min(outcome.resumed.length * stagger, STAGGER_CAP_MS);
    outcome.resumed.push(claimed);
    if (delay === 0) launch(claimed, cliSessionId);
    else setTimeout(() => launch(claimed, cliSessionId), delay);
  }
  return outcome;
}

/**
 * The reaper's part: a run marked cut off whose runner is gone, while this
 * daemon has stayed up past `INTERRUPTED_GRACE_MS`, was stopped by hand.
 * Settle it as stopped and tell its parent.
 */
export function settleStoppedByHand(args: {
  store: AgentStore;
  crons: Pick<CronStore, "coalesceOnce" | "cancelPokes">;
  dataDir: string;
  launchEnv?: LaunchEnvFor;
  now?: number;
  alive?: (pid: number | null) => boolean;
}): string[] {
  const { store, crons, dataDir, launchEnv } = args;
  const now = args.now ?? Date.now();
  const alive = args.alive ?? runnerAlive;
  const settled: string[] = [];
  for (const agent of store.listActive()) {
    if (agent.interruptedAt === null || agent.interruptedAt > now - INTERRUPTED_GRACE_MS) continue;
    if (alive(agent.pid)) continue;
    const reason = "stopped by a signal before it finished";
    if (!store.finishIfActive(agent.id, "failed", null, reason, agent.status)) continue;
    const row = store.get(agent.id);
    if (!row) continue;
    settled.push(agent.id);
    notifyParent({ store, crons, dataDir, agent: row, note: reason, launchEnv });
  }
  return settled;
}

/** Processes in a process group, by pid. */
function groupMembers(pgid: number): number[] {
  const r = spawnSync("pgrep", ["-g", String(pgid)], { encoding: "utf8" });
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isInteger(n) && n > 1);
}

/**
 * Pause every running sub-agent, for `edmund stop`: the daemon is down, and
 * "stopped" has to mean that nothing of the assistant's is still working.
 * Each run is marked cut off before its runner is signalled, so however the
 * runner and its CLI go, the next daemon resumes it. A runner's group that is
 * still there after `graceMs` is killed.
 */
export async function pauseAgents(
  store: AgentStore,
  opts: { graceMs?: number; alive?: (pid: number | null) => boolean } = {},
): Promise<Agent[]> {
  const alive = opts.alive ?? runnerAlive;
  const running = store.listActive().filter((a) => alive(a.pid));
  for (const agent of running) {
    store.markInterrupted(agent.id);
    if (agent.pid) killAgentProcess(agent.pid);
  }
  const groups = running.map((a) => a.pid).filter((pid): pid is number => !!pid);
  const deadline = Date.now() + (opts.graceMs ?? 5_000);
  const left = () => groups.filter((pgid) => groupMembers(pgid).length > 0);
  while (left().length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  for (const pgid of left()) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Gone between the look and the signal.
    }
  }
  return running;
}

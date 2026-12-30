/**
 * Looks after everything running in the background, from the daemon: the one
 * place that settles what nothing else will and starts what is waiting.
 */
import { DEFAULT_MAX_RUNNING, takeNextInLine } from "../agents/capacity.ts";
import { JobStore } from "../agents/job-store.ts";
import { endFinishedJobs, ringNews } from "../agents/news.ts";
import { reapStuckAgents } from "../agents/reaper.ts";
import { settleStoppedByHand } from "../agents/resume.ts";
import { type LaunchEnvFor, launchFromLine } from "../agents/spawn.ts";
import type { AgentStore } from "../agents/store.ts";
import { fireTriggers } from "../agents/triggers.ts";
import type { Agent } from "../agents/types.ts";
import type { CronStore } from "../cron/store.ts";
import { log } from "../util/log.ts";
import { reapStuckBgJobs } from "./reaper.ts";
import type { BgJobStore } from "./store.ts";

/** Runs that hang, crash or never start are looked for this often. */
export const SETTLE_EVERY_MS = 60_000;
/** A free place is filled, and a helper's question passed on, this soon. A
 *  few indexed reads when there is nothing to do. */
export const LOOK_EVERY_MS = 1_000;

export type SweepDeps = {
  agents: AgentStore;
  jobs: BgJobStore;
  crons: CronStore;
  dataDir: string;
  launchEnv: LaunchEnvFor;
  maxRunning?: number;
  /** Test seam: starts an agent that has its place. */
  launch?: (agent: Agent) => void;
};

/** Settle what is stuck, each kind on its own: one failing must not stop the other. */
export function settleStuckWork(deps: SweepDeps): void {
  const { agents, jobs, crons, dataDir } = deps;
  try {
    settleStoppedByHand({ store: agents, dataDir });
    reapStuckAgents(agents, dataDir);
  } catch (err) {
    log.error("agents", "sweep failed", { err: (err as Error).message });
  }
  try {
    // Pending past a minute: the runner never started. Running past twenty:
    // it crashed without reporting.
    reapStuckBgJobs(jobs, crons, { pendingStaleMs: 60_000, runningStaleMs: 20 * 60_000 });
  } catch (err) {
    log.error("bg-jobs", "sweep failed", { err: (err as Error).message });
  }
}

/**
 * Pass on what helpers have to say (agents/news.ts), and do what was set to
 * happen on it (agents/triggers.ts). Returns the conversations
 * woken, whose wake-ups are due at once.
 */
export function passOnNews(deps: Pick<SweepDeps, "agents" | "crons">): string[] {
  const channel = new JobStore(deps.agents);
  // First: one that starts on another's end keeps the job going.
  fireTriggers(channel);
  endFinishedJobs(channel);
  return ringNews(channel, deps.crons);
}

/** Start the agents that were waiting, as many as there is room for. */
export function startWaitingWork(deps: SweepDeps): Agent[] {
  const { agents, dataDir, launchEnv } = deps;
  if (agents.countWaiting() === 0) return [];
  const started = takeNextInLine(agents, deps.maxRunning ?? DEFAULT_MAX_RUNNING);
  for (const agent of started) {
    (deps.launch ?? ((a) => launchFromLine(agents, dataDir, a, launchEnv)))(agent);
  }
  if (started.length > 0) {
    log.info("agents", "started from the line", {
      ids: started.map((a) => a.id),
      still_waiting: agents.countWaiting(),
    });
  }
  return started;
}

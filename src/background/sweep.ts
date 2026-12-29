/**
 * Looks after everything running in the background, from the daemon: the one
 * place that settles what nothing else will and starts what is waiting.
 */
import { DEFAULT_MAX_RUNNING, takeNextInLine } from "../agents/capacity.ts";
import { reapStuckAgents } from "../agents/reaper.ts";
import { settleStoppedByHand } from "../agents/resume.ts";
import { type LaunchEnvFor, launchFromLine } from "../agents/spawn.ts";
import type { AgentStore } from "../agents/store.ts";
import type { Agent } from "../agents/types.ts";
import type { CronStore } from "../cron/store.ts";
import { log } from "../util/log.ts";
import { reapStuckBgJobs } from "./reaper.ts";
import type { BgJobStore } from "./store.ts";

/** Runs that hang, crash or never start are looked for this often. */
export const SETTLE_EVERY_MS = 60_000;
/** A free place is filled this soon. One indexed count when nothing waits. */
export const START_EVERY_MS = 3_000;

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
  const { agents, jobs, crons, dataDir, launchEnv } = deps;
  try {
    settleStoppedByHand({ store: agents, crons, dataDir, launchEnv });
    reapStuckAgents(agents, crons, dataDir, { launchEnv });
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

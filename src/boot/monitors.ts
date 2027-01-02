import { resolve } from "node:path";
import type { AgentStore } from "../agents/store.ts";
import type { OperatorAlert } from "../alerts/operator-alert.ts";
import type { BgJobStore } from "../background/store.ts";
import { evictIdleWorkerForMemory, getWorkerPoolStats } from "../claude/warm-pool.ts";
import type { Config } from "../config/config.ts";
import type { SessionLocks } from "../sessions/locks.ts";
import { every } from "../util/every.ts";
import { withoutProcessLog } from "../util/log-instrument.ts";
import { floodAlert } from "../watch/flood-alert.ts";
import type { WatchRuntime } from "../watch/runtime.ts";
import { daemonBusy } from "./busy.ts";
import { ExposureWatch } from "./exposure.ts";
import {
  ResourceGovernor,
  atomicStatusWriter,
  collectProcessTable,
  defaultFootprintReader,
} from "./resource-governor.ts";
import { Telemetry } from "./telemetry.ts";

/** Memory, the process tree, what can be reached from outside, and floods of alerts. */
export function startMonitors(d: {
  config: Config;
  locks: SessionLocks;
  /** Memory is short: let the embedding model go. */
  recall: { trim: () => void };
  watchRuntime: WatchRuntime;
  alert: OperatorAlert;
  agentStore: Pick<AgentStore, "runningPids">;
  bgJobStore: Pick<BgJobStore, "runningPids">;
}): { stop: () => void } {
  const { config, locks, recall, watchRuntime, alert, agentStore, bgJobStore } = d;
  const MIB = 1024 * 1024;
  const resourceGovernor = new ResourceGovernor(
    {
      softLimitBytes: config.resources.memory_soft_mb * MIB,
      hardLimitBytes: config.resources.memory_hard_mb * MIB,
      sustainedSamples: config.resources.sustained_samples,
      intervalMs: config.resources.sample_seconds * 1000,
      restartOnHardLimit: config.resources.restart_on_hard_limit,
    },
    {
      // Every 15 s: not worth a `proc` record each.
      collectProcesses: () => withoutProcessLog(() => collectProcessTable()),
      getWorkerPids: () =>
        (getWorkerPoolStats()?.workers ?? [])
          .map((worker) => worker.pid)
          .filter((pid): pid is number => pid !== null),
      getOutlivingPids: () => [...agentStore.runningPids(), ...bgJobStore.runningPids()],
      // A live call counts: see boot/busy.ts.
      isBusy: () => daemonBusy(locks),
      evictIdleWorker: evictIdleWorkerForMemory,
      trimEmbeddings: recall.trim,
      collectMemory: () => ({
        ...process.memoryUsage(),
        footprint: defaultFootprintReader()(process.pid),
      }),
      gc: () => Bun.gc(true),
      requestRestart: () => {
        const timer = setTimeout(() => process.kill(process.pid, "SIGTERM"), 250);
        timer.unref?.();
      },
      writeStatus: atomicStatusWriter(`${config.paths.data_dir}/run/resource-status.json`),
      now: Date.now,
      log: (level, message) => console[level](message),
    },
  );
  resourceGovernor.start();

  // What the machine and the process tree looked like, once a minute, on
  // record: see boot/telemetry.ts.
  const telemetry = new Telemetry({
    dataDir: resolve(config.paths.data_dir),
    intervalMs: config.logs.resource_sample_seconds * 1000,
    getWorkerPids: () =>
      (getWorkerPoolStats()?.workers ?? [])
        .map((worker) => worker.pid)
        .filter((pid): pid is number => pid !== null),
  });
  telemetry.start();

  // What on this machine can be reached from outside it: see boot/exposure.ts.
  // Every half minute, so that a door nobody registered is noticed while it
  // can still be closed before anyone finds it.
  const exposure = new ExposureWatch({
    intervalMs: config.logs.resource_sample_seconds > 0 ? 30_000 : 0,
    onOpened: (opened) => void watchRuntime.doorOpened(opened),
  });
  exposure.start();
  watchRuntime.setExposureSampler(() => exposure.sample());

  const watchAttacks = every(
    60_000,
    "tell of a flood of alerts",
    floodAlert(resolve(config.paths.logs_dir), alert),
  );
  watchAttacks.unref?.();

  return {
    stop: () => {
      resourceGovernor.stop();
      telemetry.stop();
      exposure.stop();
      clearInterval(watchAttacks);
    },
  };
}

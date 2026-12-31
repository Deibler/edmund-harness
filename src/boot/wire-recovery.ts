import { existsSync, unlinkSync } from "node:fs";
import { resumeInterruptedAgents } from "../agents/resume.ts";
import type { AgentStore } from "../agents/store.ts";
import type { OperatorAlert } from "../alerts/operator-alert.ts";
import type { BgJobStore } from "../background/store.ts";
import {
  LOOK_EVERY_MS,
  SETTLE_EVERY_MS,
  passOnNews,
  settleStuckWork,
  startWaitingWork,
} from "../background/sweep.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import type { RecentThread } from "../cron/wake-thread.ts";
import type { ChatDb } from "../imessage/db.ts";
import { toolEnv } from "../model/mcp-config.ts";
import { sweepFallbackNotices } from "../recovery/fallback.ts";
import { startOutboxDrainer } from "../recovery/outbox-drainer.ts";
import { dropLegacyRecoveryCrons, sweepStuckSessions } from "../recovery/sweeper.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { EchoCache } from "../sessions/echo-cache.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { SessionLocks } from "../sessions/locks.ts";
import type { StateStore } from "../sessions/store.ts";
import { every } from "../util/every.ts";
import { FailureEscalator } from "../util/failure-escalator.ts";
import { log } from "../util/log.ts";

/**
 * Wire up the two background loops the daemon needs for liveness:
 *
 *   1. **recovery sweep** — per-session check for unanswered inbounds.
 *      Heals known structural errors (32MB request limit, oversized images,
 *      stale Claude session ids) and invokes the model with a recovery
 *      envelope so it decides whether to reply. Rate is from
 *      `config.recovery.sweep_interval_seconds`; an escalator alerts the
 *      operator once if the sweep itself fails repeatedly.
 *
 *   2. **background work** (background/sweep.ts): settles sub-agents and tool
 *      jobs that hung or died without a word, every 60s, and starts agents
 *      that were waiting for a place, every few seconds.
 *
 * Returns the interval handles so the shutdown path can clear them.
 */
export function wireRecovery(args: {
  config: Config;
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  echoes: EchoCache;
  crons: CronStore;
  alert: OperatorAlert;
  locks: SessionLocks;
  agentStore: AgentStore;
  bgJobStore: BgJobStore;
  activeSessions: Set<SessionKey>;
  recentThread?: RecentThread;
  /** A wake-up due now was made: have it looked at now. */
  onWakeUp: () => void;
}): {
  recoveryInterval: ReturnType<typeof setInterval>;
  reaperInterval: ReturnType<typeof setInterval>;
  lineInterval: ReturnType<typeof setInterval>;
  outboxDrainInterval: ReturnType<typeof setInterval>;
} {
  const {
    onWakeUp,
    config,
    state,
    chatDb,
    contacts,
    echoes,
    crons,
    alert,
    locks,
    agentStore,
    bgJobStore,
    activeSessions,
    recentThread,
  } = args;

  if (config.recovery.enabled) {
    const dropped = dropLegacyRecoveryCrons(crons);
    if (dropped > 0) {
      console.log(`[recovery] dropped ${dropped} legacy [System recovery check] cron(s)`);
    }
  }
  // If the sweep throws every cycle (DB lock, corrupt row, a bug), it would
  // otherwise just log forever and recovery would silently never run. After
  // a run of failures: alert the operator once and thin the cycles.
  const recoveryEscalator = new FailureEscalator({
    name: "recovery-sweep",
    threshold: 5,
    onEscalate: (n, err) => {
      void alert.notify({
        category: "recovery sweep failing repeatedly",
        error: `${n} consecutive failures; last: ${err instanceof Error ? err.message : String(err)}`,
      });
    },
    onRecover: (after) => console.log(`[recovery] sweep recovered after ${after} failures`),
  });
  // One sweep pass = deliver real replies (sweepStuckSessions), then send
  // the per-burst "still on it" backstop for anything STILL unanswered past
  // the fallback deadline (sweepFallbackNotices). Ordered so a recovery turn
  // that just delivered suppresses the notice on the same tick.
  // `bootedAtMs` is stamped here — wireRecovery is called AFTER boot catch-up
  // drains, so the fallback's boot-grace window starts when live duty does.
  const bootedAtMs = Date.now();
  const runSweep = async (): Promise<void> => {
    await sweepStuckSessions({
      config,
      state,
      agents: agentStore,
      bgJobs: bgJobStore,
      crons,
      chatDb,
      echoes,
      locks,
      alert,
      activeSessions,
      recentThread,
    });
    await sweepFallbackNotices({
      config,
      state,
      chatDb,
      echoes,
      activeSessions,
      agents: agentStore,
      bgJobs: bgJobStore,
      crons,
      bootedAtMs,
    });
  };

  // Dashboard "Force sweep" button: poll for a sentinel file faster than
  // the regular sweep interval so the button is responsive. The sweep is
  // idempotent; an extra one between intervals is harmless.
  const sweepKickPath = `${config.paths.data_dir}/run/recovery-sweep.kick`;
  const checkKick = (): boolean => {
    if (!existsSync(sweepKickPath)) return false;
    try {
      unlinkSync(sweepKickPath);
    } catch {}
    console.log("[recovery] dashboard sweep kick received");
    return true;
  };
  const kickWatcher = every(2000, "dashboard asks for a recovery sweep", () => {
    if (checkKick() && !recoveryEscalator.shouldSkip()) {
      runSweep().then(
        () => recoveryEscalator.recordSuccess(),
        (err) => recoveryEscalator.recordFailure(err),
      );
    }
  });
  void kickWatcher;
  const recoveryInterval = every(
    config.recovery.sweep_interval_seconds * 1000,
    "sweep for unanswered messages",
    () => {
      if (recoveryEscalator.shouldSkip()) return;
      runSweep().then(
        () => recoveryEscalator.recordSuccess(),
        (err) => recoveryEscalator.recordFailure(err),
      );
    },
  );

  // Delivery retries on their own clock, so a queued reply no longer waits
  // for the person to write again before it goes out.
  const outboxDrainInterval = startOutboxDrainer({
    state,
    config,
    echoes,
    chatDb,
    contacts,
    crons,
  });

  // A runner starts from the env an MCP child of that parent would have:
  // the daemon's own lacks the agent model, plugins and host-access policy.
  const agentLaunchEnv = (parentKey: string, parentSandbox: string) =>
    toolEnv(config, parentKey, parentSandbox);

  // Sub-agents a shutdown or `edmund stop` cut off are started again, in the
  // conversations they were in (agents/resume.ts). Once, before the reaper's
  // first sweep could fail them for silence. A failure here costs the
  // resumes, never the boot.
  try {
    const outcome = resumeInterruptedAgents({
      store: agentStore,
      dataDir: config.paths.data_dir,
      launchEnv: agentLaunchEnv,
    });
    if (outcome.resumed.length > 0 || outcome.gaveUp.length > 0) {
      console.log(
        `[agents] cut off by the last stop: resumed=${outcome.resumed.length} not_resumed=${outcome.gaveUp.length} still_running=${outcome.alive} ids=${JSON.stringify(outcome.resumed.map((a) => a.id))}`,
      );
    }
  } catch (err) {
    console.error("[agents] could not resume the runs the last stop cut off", err);
  }

  // Everything running in the background is looked after from here on
  // (background/sweep.ts).
  const work = {
    agents: agentStore,
    jobs: bgJobStore,
    crons,
    dataDir: config.paths.data_dir,
    launchEnv: agentLaunchEnv,
    maxRunning: config.claude.agent_max_running,
  };
  const reaperInterval = every(SETTLE_EVERY_MS, "settle stuck background work", () =>
    settleStuckWork(work),
  );
  const lineInterval = every(LOOK_EVERY_MS, "start waiting helpers", () => {
    try {
      if (passOnNews(work).length > 0) onWakeUp();
      startWaitingWork(work);
    } catch (err) {
      log.error("agents", "could not look after the helpers", { err: (err as Error).message });
    }
  });

  return { recoveryInterval, reaperInterval, lineInterval, outboxDrainInterval };
}

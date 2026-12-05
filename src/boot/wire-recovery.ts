import { existsSync, unlinkSync } from "node:fs";
import { reapStuckAgents } from "../agents/reaper.ts";
import { resumeInterruptedAgents, settleStoppedByHand } from "../agents/resume.ts";
import type { AgentStore } from "../agents/store.ts";
import type { OperatorAlert } from "../alerts/operator-alert.ts";
import { reapStuckBgJobs } from "../background/reaper.ts";
import type { BgJobStore } from "../background/store.ts";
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
import { FailureEscalator } from "../util/failure-escalator.ts";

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
 *   2. **zombie reaper** — sweeps stuck sub-agents + bg jobs every 60s.
 *      Covers cases the in-runner reaper can't (solo agents that hang
 *      without exiting, teams where every member died silently, crashed
 *      bg-runners that never fired their on-exit wake-up).
 *
 * Returns the two interval handles so the shutdown path can clear them.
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
}): {
  recoveryInterval: ReturnType<typeof setInterval>;
  reaperInterval: ReturnType<typeof setInterval>;
  outboxDrainInterval: ReturnType<typeof setInterval>;
} {
  const {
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
  const kickWatcher = setInterval(() => {
    if (checkKick() && !recoveryEscalator.shouldSkip()) {
      runSweep().then(
        () => recoveryEscalator.recordSuccess(),
        (err) => recoveryEscalator.recordFailure(err),
      );
    }
  }, 2000);
  void kickWatcher;
  const recoveryInterval = setInterval(() => {
    if (recoveryEscalator.shouldSkip()) return;
    runSweep().then(
      () => recoveryEscalator.recordSuccess(),
      (err) => recoveryEscalator.recordFailure(err),
    );
  }, config.recovery.sweep_interval_seconds * 1000);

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
      crons,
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

  const reaperInterval = setInterval(() => {
    try {
      settleStoppedByHand({
        store: agentStore,
        crons,
        dataDir: config.paths.data_dir,
        launchEnv: agentLaunchEnv,
      });
      reapStuckAgents(agentStore, crons, config.paths.data_dir, {
        launchEnv: agentLaunchEnv,
      });
    } catch (err) {
      console.error("[reaper] agents error", err);
    }
    // Bg-job reaper: catches crashed bg-runner processes. Pending >60s =
    // runner never started (spawn silently failed). Running >20min = runner
    // crashed without firing its on-exit wake-up. Without this, the session
    // would never get invoked again for that job.
    try {
      reapStuckBgJobs(bgJobStore, crons, {
        pendingStaleMs: 60_000,
        runningStaleMs: 20 * 60 * 1000,
      });
    } catch (err) {
      console.error("[reaper] bg-jobs error", err);
    }
  }, 60_000);

  return { recoveryInterval, reaperInterval, outboxDrainInterval };
}

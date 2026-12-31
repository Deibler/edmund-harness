import { resolve } from "node:path";
import { startHeartbeat } from "../alerts/heartbeat.ts";
import type { OperatorAlert } from "../alerts/operator-alert.ts";
import type { BgJobStore } from "../background/store.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import { maybeRunPersonaProbes, runWeeklyEvalIfDue } from "../evals/loop.ts";
import type { ChatDb } from "../imessage/db.ts";
import { sweepAllArchives } from "../persona/archive.ts";
import { reapSandboxCaches } from "../persona/sandbox-reaper.ts";
import { startDailyCostLine } from "../spend/day-line.ts";
import { REPO_ROOT } from "../util/daemon-restart.ts";
import { every } from "../util/every.ts";
import { runLogJanitor } from "../util/log-files.ts";
import { log } from "../util/log.ts";
import { runCommand } from "../util/run-command.ts";

/**
 * What the daemon does on a clock of its own and nobody waits for: telling the
 * outside it is alive, reviewing its own work, and clearing up.
 */

export function startHeartbeats(config: Config): void {
  if (config.heartbeat.url && config.heartbeat.secret) {
    startHeartbeat({
      url: config.heartbeat.url,
      secret: config.heartbeat.secret,
      everyMs: config.heartbeat.every_minutes * 60_000,
    });
    log.info("heartbeat", "beating to the watch outside this Mac", {
      every_min: config.heartbeat.every_minutes,
    });
  }
  startDailyCostLine({
    dataDir: config.paths.data_dir,
    statePath: resolve(config.paths.data_dir, "state", "cost-line.json"),
  });
}

export function startReviews(d: { config: Config; chatDb: ChatDb; alert: OperatorAlert }): void {
  const { config, chatDb, alert } = d;
  // Eval loop v1: weekly judged transcript sample + persona-change probe
  // replay (both no-op unless due — the interval just gives them chances
  // to run). Post-boot delay keeps the judge off the boot path.
  const evalTick = () => {
    const deps = { config, chatDb, dataDir: config.paths.data_dir, alert };
    runWeeklyEvalIfDue(deps).catch((err) => console.error("[evals] weekly failed", err));
    maybeRunPersonaProbes(deps).catch((err) => console.error("[evals] probes failed", err));
  };
  const evalTimer = every(6 * 3_600_000, "weekly review", evalTick);
  evalTimer.unref?.();
  setTimeout(evalTick, 2 * 60_000).unref?.();
}

export function startLogTidy(config: Config): { stop: () => void } {
  // Keep the logs within [logs]: file what rotation moved aside, compress
  // days that are over, drop what is past retention. A minute after boot so
  // the first pass, which meets whatever the last run left, is not in its way.
  const logPolicy = {
    retentionDays: config.logs.retention_days,
    compressAfterDays: config.logs.compress_after_days,
    maxTotalMb: config.logs.max_total_mb,
    captureMaxMb: config.logs.capture_max_mb,
  };
  const tidyLogs = () =>
    void runLogJanitor(resolve(config.paths.logs_dir), logPolicy)
      .then((report) => {
        const did =
          report.settled.files + report.compressed + report.removed + report.captured.length;
        if (did > 0 || report.errors.length > 0) {
          log.info("log", "logs tidied", {
            filed: report.settled.files,
            compressed: report.compressed,
            removed: report.removed,
            removed_mb: Math.round(report.removedBytes / (1024 * 1024)),
            emptied: report.captured.join(",") || undefined,
            errors: report.errors.length ? report.errors.join("; ") : undefined,
          });
        }
      })
      .catch((err) => log.warn("log", "log tidy failed", { err: (err as Error).message }));
  const firstTidy = setTimeout(tidyLogs, 60_000);
  firstTidy.unref?.();
  const logTidyTimer = every(3_600_000, "tidy the logs", tidyLogs);
  logTidyTimer.unref?.();
  return {
    stop: () => {
      clearTimeout(firstTidy);
      clearInterval(logTidyTimer);
    },
  };
}

/**
 * Size gate for person files, group files and SOUL.md: shrink any
 * oversized live file by moving its oldest dated bullets to the
 * append-only archive (indexed + searchable — nothing deleted). Runs once
 * at boot; the maintainer re-runs it per file after each append, and
 * appendSelfNote after each self-note.
 */
export function sweepArchivesAtBoot(): void {
  try {
    const swept = sweepAllArchives();
    if (swept.files > 0) {
      console.log(
        `[persona-archive] archived ${swept.moved} aged bullets from ${swept.files} oversized file(s)`,
      );
    }
  } catch (err) {
    console.warn(`[persona-archive] boot sweep failed: ${(err as Error).message}`);
  }
}

/** Files nobody will open again, and shares whose time is up. */
export function startReapers(config: Config): { stop: () => void } {
  // Sandbox cache reaper: every 6h sweep machine-generated assets
  // (screenshots, PDFs, .resized images, .inline-images, bg cf-execute
  // outputs) older than 7 days from every sandbox. Caps disk use
  // without depending on session eviction (which may never happen for
  // a healthy long-running thread). Synchronous fs walk on a 6h
  // cadence is cheap. Fires once at boot too, so a long-running
  // daemon doesn't have to wait 6h for the first sweep after restart.
  const SANDBOX_REAP_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const SANDBOX_REAP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const sandboxRoot = `${process.cwd()}/sandbox`;
  const runSandboxReap = () => {
    try {
      reapSandboxCaches({ sandboxRoot, maxAgeMs: SANDBOX_REAP_MAX_AGE_MS });
    } catch (err) {
      console.error("[sandbox-reaper] failed", err);
    }
  };
  runSandboxReap();
  const sandboxReapInterval = every(
    SANDBOX_REAP_INTERVAL_MS,
    "reap old sandbox files",
    runSandboxReap,
  );
  sandboxReapInterval.unref?.();

  // Instant-share leases are external processes by design, so they need an
  // independent clock: the served page cannot be responsible for receiving a
  // request after its own expiry. The reaper validates every recorded PID and
  // quick-tunnel command before signaling; named Cloudflare tunnels are never
  // candidates.
  let instantShareReapRunning = false;
  const runInstantShareReap = async () => {
    if (instantShareReapRunning) return;
    instantShareReapRunning = true;
    try {
      const script = resolve(REPO_ROOT, "skills/instant-share/scripts/reap.py");
      const configDir = resolve(config.paths.data_dir, "instant-share");
      // A reaper that never ended would leave this flag set, and no share
      // would be taken down again until the next start.
      const { stdout, stderr, code } = await runCommand(
        ["python3", script, "--config-dir", configDir, "--json"],
        { timeoutMs: 60_000 },
      );
      if (code !== 0) {
        console.warn(
          `[instant-share] lease reaper failed (${code}): ${stderr.trim().slice(0, 300)}`,
        );
        return;
      }
      const result = JSON.parse(stdout) as {
        stopped?: number;
        expired?: number;
        stale?: number;
      };
      if ((result.stopped ?? 0) + (result.stale ?? 0) > 0) {
        console.log(
          `[instant-share] lease reaper: stopped=${result.stopped ?? 0} ` +
            `expired=${result.expired ?? 0} stale=${result.stale ?? 0}`,
        );
      }
    } catch (error) {
      console.warn(`[instant-share] lease reaper error: ${(error as Error).message}`);
    } finally {
      instantShareReapRunning = false;
    }
  };
  void runInstantShareReap();
  const instantShareReapInterval = every(60_000, "take down expired shares", () =>
    runInstantShareReap(),
  );
  instantShareReapInterval.unref?.();

  return {
    stop: () => {
      clearInterval(sandboxReapInterval);
      clearInterval(instantShareReapInterval);
    },
  };
}

export function retireOldJobNotes(bgJobStore: BgJobStore, crons: CronStore): void {
  // Belt-and-suspenders cleanup after the 2026-05-18 wake-recovery
  // spam: (a) suppress any old finished-without-wake rows so the
  // reaper can't fire on them, (b) cancel any pending recovery-cron
  // envelopes the prior buggy run left queued. The migration backfill
  // in BgJobStore handles fresh boots; this catches a daemon that
  // was killed mid-spam with the column already present.
  const suppressedOld = bgJobStore.suppressOldMissedWakes(60 * 60 * 1000);
  if (suppressedOld > 0) {
    console.warn(
      `[bg-jobs] startup: suppressed ${suppressedOld} stale missed-wake rows (older than 1h)`,
    );
  }
  const purgedRecoveryCrons = crons.hardDeleteInactiveByEventPattern(
    "recovered by reaper after crash",
  );
  const cancelledRecoveryCrons = (() => {
    let n = 0;
    for (const job of crons.listActive()) {
      if (job.systemEvent.includes("recovered by reaper after crash")) {
        try {
          if (crons.cancel(job.id)) n++;
        } catch {}
      }
    }
    return n;
  })();
  if (purgedRecoveryCrons + cancelledRecoveryCrons > 0) {
    console.warn(
      `[bg-jobs] startup: cleaned up ${cancelledRecoveryCrons} active + ${purgedRecoveryCrons} historical recovery-cron rows`,
    );
  }
}

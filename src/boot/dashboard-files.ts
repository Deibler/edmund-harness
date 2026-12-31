import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { flushWorkerPool, getWorkerPoolStats } from "../claude/warm-pool.ts";
import type { Config } from "../config/config.ts";
import type { PersonMaintainer } from "../persona/maintainer-observer.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import { every } from "../util/every.ts";

/** The files the dashboard and the daemon speak through: they are two processes. */
export function startDashboardFiles(d: {
  config: Config;
  state: StateStore;
  personMaintainer: PersonMaintainer;
}): { stop: () => void } {
  const { config, state, personMaintainer } = d;
  // Dashboard "Force run" button for the people maintainer. Body is JSON:
  // `{ at, sessionKey }`. If sessionKey is null we run every enrolled
  // session sequentially (cheap — runNow is async and the maintainer
  // already has its own min-interval guard, which we bypass).
  const peopleKickPath = `${config.paths.data_dir}/run/people-maintainer.kick`;
  const peopleKickTimer = every(3000, "dashboard asks for a maintainer pass", async () => {
    if (!existsSync(peopleKickPath)) return;
    let body: { sessionKey: string | null } = { sessionKey: null };
    try {
      body = JSON.parse(await Bun.file(peopleKickPath).text()) as { sessionKey: string | null };
    } catch {}
    try {
      unlinkSync(peopleKickPath);
    } catch {}
    if (body.sessionKey) {
      console.log(`[maintainer] dashboard force-run for ${body.sessionKey}`);
      await personMaintainer.runNow(body.sessionKey as SessionKey);
    } else {
      const sessions = state.listSessions();
      console.log(`[maintainer] dashboard force-run for ALL ${sessions.length} sessions`);
      for (const s of sessions) {
        await personMaintainer.runNow(s.sessionKey as SessionKey);
      }
    }
  });
  peopleKickTimer.unref?.();

  // Dump claude-pool stats to disk every 5 s so the dashboard (running in
  // a different process) can show live worker counts and miss rate. The
  // pool itself only logs every 10 min — too coarse for an operator UI.
  const poolStatsTimer = every(5_000, "warm worker numbers for the dashboard", async () => {
    try {
      const flushPath = `${config.paths.data_dir}/run/pool-flush.kick`;
      if (existsSync(flushPath)) {
        try {
          unlinkSync(flushPath);
        } catch {}
        const n = await flushWorkerPool();
        console.log(`[claude-pool] dashboard flush kicked, evicted ${n} workers`);
      }
      const stats = getWorkerPoolStats();
      if (stats) {
        const path = `${config.paths.data_dir}/run/pool-stats.json`;
        const payload = {
          ...stats,
          enabled: config.claude.pool.enabled,
          maxWorkers: config.claude.pool.max_workers,
          windowStartMs: Date.now(),
        };
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(`${path}.tmp`, JSON.stringify(payload));
        renameSync(`${path}.tmp`, path);
      }
    } catch {}
  });
  poolStatsTimer.unref?.();

  return {
    stop: () => {
      clearInterval(peopleKickTimer);
      clearInterval(poolStatsTimer);
    },
  };
}

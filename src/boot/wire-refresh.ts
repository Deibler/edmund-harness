import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import { integrationExport } from "../integrations/optional.ts";
import { RefreshWatcher, buildRefreshRepairEvent } from "../refresh/runner.ts";
import { RefreshScriptStore } from "../refresh/store.ts";
import { hostAccess } from "../security/policy.ts";
import { isBlocked } from "../sessions/blocked.ts";

export function wireRefresh(d: { config: Config; crons: CronStore; poke: () => void }): {
  stop: () => void;
  close: () => void;
} {
  const { config, crons, poke } = d;
  // Refresh-script watcher: model-authored DETERMINISTIC recurring actions
  // (e.g. the mirror weather widget). The daemon runs the script + applies
  // its output on schedule with zero model turns; the owning session's
  // model is woken (one-shot cron) only when a script fails persistently.
  const refreshStore = new RefreshScriptStore(config.paths.data_dir);
  const refreshWatcher = new RefreshWatcher({
    store: refreshStore,
    isBlocked,
    intervalMs: 60_000,
    apply: async (script, value) => {
      if (script.applyKind === "mirror_content") {
        type MirrorApply = (
          dataDir: string,
          cfg: typeof config,
          v: unknown,
        ) => { ok: true; summary: string } | { ok: false; error: string };
        const apply = await integrationExport<MirrorApply>(
          "mirror",
          "refresh.ts",
          "applyMirrorRefresh",
        );
        if (!apply) return { ok: false, error: "mirror integration unavailable" };
        return apply(config.paths.data_dir, config, value);
      }
      return { ok: false, error: `unknown apply kind: ${script.applyKind}` };
    },
    escalate: (script, error, failures) => {
      crons.create({
        sessionKey: script.sessionKey,
        systemEvent: buildRefreshRepairEvent(script, error, failures),
        schedule: { kind: "once", atMs: Date.now() + 1000 },
      });
      poke();
    },
    onError: (err) => console.error("[refresh-watcher] error", err),
  });
  if (hostAccess(config) === "full") {
    refreshWatcher.start();
  } else {
    console.log(
      '[refresh] not started: refresh scripts are model-authored code; set [security].model_host_access = "full" to enable',
    );
  }
  console.log(`[refresh] script watcher started (${refreshStore.listArmed().length} armed)`);
  return { stop: () => refreshWatcher.stop(), close: () => refreshStore.close() };
}

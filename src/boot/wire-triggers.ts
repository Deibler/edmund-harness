import type { OperatorAlert } from "../alerts/operator-alert.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import type { ChatDb } from "../imessage/db.ts";
import * as intSettings from "../integrations/settings.ts";
import { hostAccess } from "../security/policy.ts";
import { defaultProbe } from "../triggers/evaluate.ts";
import { DataTriggerStore } from "../triggers/store.ts";
import { DataTriggerWatcher } from "../triggers/watcher.ts";

/**
 * Data-trigger watcher: model-authored watch conditions (URL probes or
 * JS evaluated inside the live RadarOmega app) checked here for free;
 * the model is invoked via one-shot cron only when a condition fires.
 */
export function wireTriggers(d: {
  config: Config;
  chatDb: ChatDb;
  crons: CronStore;
  alert: OperatorAlert;
  poke: () => void;
}): { stop: () => void; close: () => void } | null {
  const { config, chatDb, crons, alert, poke } = d;
  if (!config.triggers.enabled) return null;
  const dataTriggerStore = new DataTriggerStore(config.paths.data_dir);
  const dataTriggerWatcher = new DataTriggerWatcher({
    store: dataTriggerStore,
    intervalMs: config.triggers.tick_seconds * 1000,
    probe: defaultProbe(intSettings.radaromega(config).cdp_port, chatDb),
    fire: (sessionKey, systemEvent, agent) => {
      crons.create({
        sessionKey,
        systemEvent,
        schedule: { kind: "once", atMs: Date.now() + 1000 },
        ...(agent ? { agent } : {}),
      });
      poke();
    },
    onError: (err) => console.error("[trigger-watcher] error", err),
    onPersistentFailure: (t, error, failures) => {
      void alert.notify({
        category: "trigger-persistent-failure",
        error: `${t.name} (${t.id}): ${error}`,
        context: {
          session: t.sessionKey,
          consecutiveFailures: failures,
          note: "checks backing off up to 1h — fix or cancel via list_triggers/cancel_trigger",
        },
      });
    },
    onAutoDisarm: (t, error, failures) => {
      void alert.notify({
        category: "trigger-auto-disarmed",
        error: `${t.name} (${t.id}): ${error}`,
        context: {
          session: t.sessionKey,
          consecutiveFailures: failures,
          note: "the endpoint never came back, so this trigger is now disarmed and will not be checked again — recreate it with set_trigger once the URL is live",
        },
      });
    },
  });
  if (hostAccess(config) === "full") {
    dataTriggerWatcher.start();
  } else {
    console.log(
      '[trigger-watcher] not started: data triggers run model-authored predicates; set [security].model_host_access = "full" to enable',
    );
  }
  const armed = dataTriggerStore.listArmed().length;
  console.log(`[triggers] data-trigger watcher started (${armed} armed)`);
  return { stop: () => dataTriggerWatcher.stop(), close: () => dataTriggerStore.close() };
}

import { join } from "node:path";
import { OperatorAlert } from "../alerts/operator-alert.ts";
import { AlertStore } from "../alerts/store.ts";
import { UndeliveredAlert } from "../alerts/undelivered.ts";
import type { Config } from "../config/config.ts";
import { setGhostAlertHook } from "../ghost/think.ts";
import { healMessagingRegistry } from "../imessage/bridge/index.ts";
import type { ChatDb } from "../imessage/db.ts";
import { configureSendVerification } from "../imessage/send.ts";
import type { OutageEvent } from "../memory/outage.ts";
import type { StateStore } from "../sessions/store.ts";
import { log } from "../util/log.ts";
import { crashesSinceLastBoot, describeUptime } from "./runtime-crash.ts";

/** How the operator hears of a failure, and the failures that are told from the first moment. */
export function wireAlerts(d: { config: Config; state: StateStore; chatDb: ChatDb }): {
  alert: OperatorAlert;
  onRecallOutage: (event: OutageEvent) => void;
} {
  const { config, state, chatDb } = d;
  const alertStore = new AlertStore(config.paths.data_dir);
  const alert = new OperatorAlert({
    operatorHandle: config.alerts.operator_handle,
    minIntervalMinutes: config.alerts.min_interval_minutes,
    store: alertStore,
  });
  // Two failures that used to leave no trace in daemon.log. A runtime crash
  // writes only to launchd's stderr, so the boot after it speaks for it. And
  // an embedder that stays broken looked like messages with nothing to
  // recall; now the operator hears about it, and about its end.
  const { crashes, alert: alertCrash } = crashesSinceLastBoot({
    stderrPath: join(config.paths.logs_dir, "services", "launchd.err.log"),
    cursorPath: join(config.paths.data_dir, "state", "runtime-crash-cursor.json"),
    entry: "main.ts",
  });
  for (const crash of crashes) {
    log.error("boot", "the previous run ended in a runtime crash", {
      runtime: crash.runtime,
      panic: crash.panic,
      uptime: describeUptime(crash.uptimeMs),
      report: crash.report ?? "none",
    });
  }
  const lastCrash = crashes.at(-1);
  if (lastCrash && alertCrash) {
    void alert.notify({
      category: "runtime-crash",
      error: `${lastCrash.runtime} crashed and the daemon was restarted: ${lastCrash.panic}`,
      context: { crashes: crashes.length, uptime: describeUptime(lastCrash.uptimeMs) },
    });
  }
  const onRecallOutage = (event: OutageEvent) => {
    const minutes = Math.round(event.failingForMs / 60_000);
    if (event.kind === "recovered") {
      log.info("recall", "recall is working again", {
        part: event.part,
        failures: event.failures,
        minutes,
      });
      return;
    }
    log.error("recall", "recall keeps failing; replies are going out without it", {
      part: event.part,
      failures: event.failures,
      minutes,
      err: event.error,
    });
    void alert.notify({
      category: "recall-embedder",
      error: `Recall is off: it has failed ${event.failures} times in a row. ${event.error}`,
      context: { part: event.part, minutes },
    });
  };
  // Every send is checked against chat.db for where it actually landed. A
  // self-route first tries to clear on its own (soft resends); a persistent one
  // relaunches Messages to re-resolve the registry. imagent is deliberately
  // never restarted here — its churn leaves inbound receive stale. The operator
  // hears about it only when a message is genuinely lost, not on every catch.
  const undelivered = new UndeliveredAlert({ alert, state, chatDb });
  configureSendVerification({
    chatDbPath: config.paths.chat_db,
    selfHandles: config.self.handles,
    // Rebuild the registry when a self-route persists past the soft retries.
    // Silent on its own — recovery success is not worth an alert.
    onMisdelivery: (event) =>
      healMessagingRegistry(`${event.intended} → ${event.landedIdentifier}`),
    // Recovery rounds running out is not "the message never went" — the reply
    // is about to enter the durable outbox, which usually flushes within a
    // couple of minutes. The deferred alert re-checks ground truth after a
    // grace window and only tells the operator about a message still stuck.
    onUnrecovered: (event) => undelivered.report(event),
  });
  // Repeated ghost spawn failures (previously ~4.5% of ticks, silent)
  // escalate to the operator after 3 consecutive misses. OperatorAlert's
  // signature dedupe + min-interval already rate-limit it.
  setGhostAlertHook((category, error, context) => {
    void alert.notify({ category, error, context });
  });
  return { alert, onRecallOutage };
}

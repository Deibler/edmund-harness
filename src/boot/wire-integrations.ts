import type { Deps } from "../channels/deps.ts";
import type { SessionPipeline } from "../channels/pipeline.ts";
import { prepareChannelTurn } from "../channels/prepare.ts";
import { injectIntoRunningTurnAndConfirm } from "../claude/warm-pool.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import { startIntegrationRuntimes } from "../integrations/host.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { SessionLocks } from "../sessions/locks.ts";
import type { StateStore } from "../sessions/store.ts";
import { daemonBusy } from "./busy.ts";

/**
 * Integration runtimes (the printer's watch loop, RadarOmega freshness
 * watchdog, the mirror bridge, …). Each package declares its runtime in
 * `manifest.yaml`; the registry imports and starts only the ones installed
 * AND enabled, so this block does not name any specific integration and an
 * absent package is simply a no-op.
 *
 * `fireSystemEvent` is the shared wake path: a watcher inserts a one-shot
 * cron row and pokes the scheduler, which picks it up within ~2s. That is
 * the same mechanism agent completions use — integrations get no private
 * route into a session.
 */
export function wireIntegrations(d: {
  config: Config;
  state: StateStore;
  contacts: ContactBook;
  crons: CronStore;
  locks: SessionLocks;
  pipeline: SessionPipeline;
  interruptTurn: (key: SessionKey, reason: string) => boolean;
  poke: () => void;
  setLifecycle: (lifecycle: Deps["mirrorLifecycle"]) => void;
}): ReturnType<typeof startIntegrationRuntimes> {
  const { config, state, contacts, crons, locks, pipeline, interruptTurn, poke, setLifecycle } = d;
  return startIntegrationRuntimes({
    config,
    isBusy: () => daemonBusy(locks),
    fireSystemEvent: (sessionKey, systemEvent, opts) => {
      crons.create({
        sessionKey,
        systemEvent,
        schedule: { kind: "once", atMs: Date.now() + 1000 },
        attachImages: opts?.attachImages,
      });
      poke();
    },
    // Channel capabilities. Granted to integrations that are a conversational
    // medium (the mirror) rather than a tool surface: they need to push turns
    // through the pipeline, interrupt one mid-flight, watch the model's
    // lifecycle, and register as a delivery target. A tool-only integration
    // never receives these.
    channel: {
      pipeline,
      interruptTurn,
      addToTurn: injectIntoRunningTurnAndConfirm,
      setLifecycle: (lifecycle) => {
        setLifecycle(lifecycle as Deps["mirrorLifecycle"]);
      },
      prepareTurn: (sessionKey, fromHandle) => {
        void prepareChannelTurn(sessionKey, fromHandle, { config, state, contacts });
      },
      setDeliverer: (deliver) => {
        void import("../channels/deliver.ts").then(({ setMirrorDeliverer }) =>
          setMirrorDeliverer(deliver as Parameters<typeof setMirrorDeliverer>[0]),
        );
      },
    },
  });
}

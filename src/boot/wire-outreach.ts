import type { Deps } from "../channels/deps.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import { intensityTable, resolveIntensity } from "../ghost/intensity.ts";
import { GhostObserver } from "../ghost/observer.ts";
import { sweepFireOutcomes } from "../ghost/outcomes.ts";
import { GhostPrefsStore, autoEnrollSessions } from "../ghost/prefs.ts";
import { initSemaphore } from "../ghost/semaphore.ts";
import type { ChatDb } from "../imessage/db.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { SessionKey } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import { every } from "../util/every.ts";

/** Writing to somebody first (`[brown_nose]`): who is enrolled, when it is considered, and how it went. */
export function wireOutreach(d: {
  config: Config;
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  crons: CronStore;
  isLeftAlone: (key: SessionKey) => boolean;
}) {
  const { config, state, chatDb, contacts, crons, isLeftAlone } = d;
  // Brown-nose: open the prefs store and auto-enroll any session that
  // doesn't yet have a row. Idempotent — re-runs on every boot, no-op
  // when everyone is already enrolled. See docs/design/brownnose-plan.md.
  const ghostPrefs = new GhostPrefsStore(config.paths.data_dir);
  if (config.brown_nose.enabled) {
    const intensityParams = resolveIntensity(config.brown_nose.intensity);
    const enrolled = autoEnrollSessions(
      ghostPrefs,
      state
        .listSessions()
        .map((s) => ({
          sessionKey: s.sessionKey as SessionKey,
          isGroup: s.isGroup === 1,
        }))
        // Guest/vouched DMs never enroll in proactive outreach.
        .filter((s) => !isLeftAlone(s.sessionKey)),
      {
        dmEnabled: config.brown_nose.dms_enabled_by_default,
        groupEnabled: config.brown_nose.groups_enabled_by_default,
        timezone: config.brown_nose.default_timezone,
        weeklyCap: intensityParams.weeklyCap,
      },
    );
    if (enrolled > 0) {
      console.log(
        `[brown-nose] auto-enrolled ${enrolled} session${enrolled === 1 ? "" : "s"} ` +
          `(intensity ${config.brown_nose.intensity}, dm_default=${config.brown_nose.dms_enabled_by_default}, group_default=${config.brown_nose.groups_enabled_by_default})`,
      );
    }
    // Operator changed intensity? Restamp weekly caps still sitting on a
    // (now-stale) intensity default — caps were previously frozen at
    // enrollment, so "make it more aggressive" never reached them.
    const synced = ghostPrefs.syncWeeklyCapsToIntensity(
      intensityTable().map((r) => r.weeklyCap),
      intensityParams.weeklyCap,
    );
    if (synced > 0) {
      console.log(
        `[brown-nose] weekly caps synced to intensity ${config.brown_nose.intensity}: ${synced} session${synced === 1 ? "" : "s"} → ${intensityParams.weeklyCap}/wk`,
      );
    }
  }
  // Brown-nose concurrency guard — global cap across all sessions.
  initSemaphore({
    maxConcurrent: config.brown_nose.max_concurrent_fires,
    minSpacingMs: config.brown_nose.min_seconds_between_fires * 1000,
  });
  // Start the ghost observer. Phase 3: when ghost says act:true, the
  // observer enqueues a brown-nose cron row that the existing scheduler
  // picks up — fireJob routes [BROWN_NOSE] events to src/ghost/fire.ts.
  const ghostDeps: ConstructorParameters<typeof GhostObserver>[0] = {
    config,
    chatDb,
    contacts,
    prefs: ghostPrefs,
    crons,
    state,
    isExcludedSession: isLeftAlone,
  };
  const ghostObserver = new GhostObserver(ghostDeps);
  ghostObserver.start();
  // Set once the SMS channel is up (`attachSms`): how the sweep learns of a
  // reply on the text-message line, which chat.db never sees.
  let smsFirstInboundAfter: ((id: string, sinceMs: number) => number | null) | undefined;
  // Engagement-outcome backfill: stamp engaged/ignored on proactive fires
  // from observable behavior (did the user text back within the window?).
  // Without this, every fire stays outcome=null forever and engagement
  // decay never learns. 10-min cadence is plenty — verdicts are hour-scale.
  const outcomeSweep = every(10 * 60 * 1000, "settle proactive outcomes", () => {
    try {
      sweepFireOutcomes({ prefs: ghostPrefs, chatDb, state, contacts, smsFirstInboundAfter });
    } catch (err) {
      console.error("[brown-nose-outcome] sweep failed", err);
    }
  });
  outcomeSweep.unref?.();
  return {
    prefs: ghostPrefs,
    observer: ghostObserver,
    /** The SMS channel is up: its transcript is read as well. */
    attachSms: (
      providers: NonNullable<Deps["sms"]>,
      firstInboundAfter: (id: string, sinceMs: number) => number | null,
    ) => {
      ghostDeps.sms = providers;
      smsFirstInboundAfter = firstInboundAfter;
    },
    stopSweep: () => clearInterval(outcomeSweep),
  };
}

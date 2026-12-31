import { exec } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { takePosts } from "./agents/feed.ts";
import { isResultEvent } from "./agents/messages.ts";
import { AgentStore } from "./agents/store.ts";
import { startHeartbeat } from "./alerts/heartbeat.ts";
import { OperatorAlert } from "./alerts/operator-alert.ts";
import { AlertStore } from "./alerts/store.ts";
import { UndeliveredAlert } from "./alerts/undelivered.ts";
import { BgJobStore } from "./background/store.ts";
import { banner, highWaterMark } from "./boot/banner.ts";
import { watchBlocked } from "./boot/blocked-watch.ts";
import { daemonBusy } from "./boot/busy.ts";
import { type CatchUp, runCatchUp } from "./boot/catchup.ts";
import { ExposureWatch } from "./boot/exposure.ts";
import { hardenHarnessPermissions } from "./boot/harden-permissions.ts";
import { checkLoadout, formatLoadoutReport } from "./boot/loadout-check.ts";
import { LoopLagMonitor, describeWindow } from "./boot/loop-lag.ts";
import { schedulingPriority, throttledQosWarning } from "./boot/qos.ts";
import {
  ResourceGovernor,
  atomicStatusWriter,
  collectProcessTable,
  defaultFootprintReader,
} from "./boot/resource-governor.ts";
import { reportRestartAtBoot, startRestartWatch } from "./boot/restart-watch.ts";
import { crashesSinceLastBoot, describeUptime } from "./boot/runtime-crash.ts";
import { missingStorage } from "./boot/storage.ts";
import { Telemetry } from "./boot/telemetry.ts";
import { wireThreadGap } from "./boot/thread-gap.ts";
import { wireRecall } from "./boot/wire-recall.ts";
import { wireRecovery } from "./boot/wire-recovery.ts";
import { startCallRuntime } from "./calls/runtime.ts";
import { isBargeIn } from "./channels/barge-in.ts";
import {
  deliverReply,
  setGrokDeliverer,
  setSmsDeliverer,
  setWebsiteDeliverer,
} from "./channels/deliver.ts";
import type { Deps } from "./channels/deps.ts";
import { wakeThread } from "./channels/history.ts";
import { type BatchHandler, SessionPipeline, leftUnanswered } from "./channels/pipeline.ts";
import { prepareChannelTurn } from "./channels/prepare.ts";
import { sanitizeOutbound } from "./channels/sanitize-outbound.ts";
import { toPendingEntry, writePending } from "./channels/session-queue.ts";
import { handleBatch, queryTextAhead, shouldAccept } from "./channels/turn.ts";
import { startCliWatch } from "./claude/cli-canary.ts";
import { showToRunningTurn } from "./claude/mid-turn.ts";
import { loadConfig } from "./config/config.ts";
import { startCreditsMaintenance } from "./credits/maintenance.ts";
import { CronStore } from "./cron/store.ts";
import { maybeRunPersonaProbes, runWeeklyEvalIfDue } from "./evals/loop.ts";
import { AddressChecker } from "./gating/address-check.ts";
import { guestGateFor } from "./gating/allowlist.ts";
import { ChipIn } from "./gating/chip-in.ts";
import { intensityTable, resolveIntensity } from "./ghost/intensity.ts";
import { GhostObserver } from "./ghost/observer.ts";
import { sweepFireOutcomes } from "./ghost/outcomes.ts";
import { GhostPrefsStore, autoEnrollSessions } from "./ghost/prefs.ts";
import { initSemaphore } from "./ghost/semaphore.ts";
import { setGhostAlertHook } from "./ghost/think.ts";
import { createGrokChannel } from "./grok/channel.ts";
import { type GrokRelay, trackGrokTurns } from "./grok/relay.ts";
import { resolveDmTier } from "./guests/access.ts";
import { GuestStore } from "./guests/store.ts";
import { IdeationObserver } from "./ideation/observer.ts";
import { IdeationStore } from "./ideation/store.ts";
import {
  controlSocketPath,
  healMessagingRegistry,
  serveBridgeControl,
  startBridge,
  stopBridge,
} from "./imessage/bridge/index.ts";
import { ChatDb } from "./imessage/db.ts";
import { dmChatGuid, getGroupParticipants } from "./imessage/participants.ts";
import { lookupReplyContext } from "./imessage/reply-lookup.ts";
import { configureSendVerification } from "./imessage/send.ts";
import type { InboundMessage } from "./imessage/types.ts";
import { startWatcher } from "./imessage/watcher.ts";
import * as intSettings from "./integrations/settings.ts";
import { backendForModel } from "./model/backend.ts";
import { setGroupMembers } from "./model/prompt-sections.ts";
import { cliModelRoles } from "./model/roles.ts";
import { activeFreshRun } from "./model/runner.ts";
import { snapshotPathFor, subjectCoverage } from "./model/subject-freeze.ts";
import { subjectPathForSession } from "./persona/after-compaction.ts";
import { sweepAllArchives } from "./persona/archive.ts";
import { PersonMaintainer } from "./persona/maintainer-observer.ts";
import type { MaintenanceDeps } from "./persona/maintainer.ts";
import { reapSandboxCaches } from "./persona/sandbox-reaper.ts";
import { SettledBeside } from "./persona/settled-beside.ts";
import { fireJob } from "./scheduler/fire.ts";
import { replayCutOffFires } from "./scheduler/replay.ts";
import { Scheduler } from "./scheduler/scheduler.ts";
import { hostAccess } from "./security/policy.ts";
import { AddressBook } from "./sessions/address-book.ts";
import { isBlocked } from "./sessions/blocked.ts";
import { anyVoiceLive, voiceBindingFor } from "./sessions/call-binding.ts";
import { ContactBook } from "./sessions/contacts.ts";
import { EchoCache } from "./sessions/echo-cache.ts";
import {
  type SessionKey,
  chatIdFromKey,
  isDmSession,
  normalizeHandle,
  sessionKeyFor,
} from "./sessions/key.ts";
import { LearnedNames } from "./sessions/learned-names.ts";
import { chatGuidsForSession } from "./sessions/session-scope.ts";
import { SkillCurator } from "./skills/curator-observer.ts";
import { makeSkillSuggester } from "./skills/suggest.ts";
import { createSmsChannel } from "./sms/channel.ts";
import { resolveTwilioCreds } from "./sms/creds.ts";
import { startSmsServer } from "./sms/server.ts";
import { SmsStore } from "./sms/store.ts";
import { ensureTwilioWebhooks } from "./sms/twilio-config.ts";
import { startDailyCostLine } from "./spend/day-line.ts";
import { floodAlert } from "./watch/flood-alert.ts";
import { startWatch } from "./watch/runtime.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const execAsync = promisify(exec);
import { stopInOrder } from "./boot/shutdown.ts";
import { clearAbandonedTurnSends } from "./channels/turn-sends.ts";
import {
  evictIdleWorkerForMemory,
  flushWorkerPool,
  getWorkerPoolStats,
  injectIntoRunningTurn,
  injectIntoRunningTurnAndConfirm,
  shutdownWorkerPool,
} from "./claude/warm-pool.ts";
import { startIntegrationRuntimes, stopIntegrationRuntimes } from "./integrations/host.ts";
import { integrationExport } from "./integrations/optional.ts";
import { initRegistryFromConfig } from "./integrations/registry.ts";
import type { OutageEvent } from "./memory/outage.ts";
import { guardTurnWorkers } from "./model/turn-workers.ts";
import { RefreshWatcher, buildRefreshRepairEvent } from "./refresh/runner.ts";
import { RefreshScriptStore } from "./refresh/store.ts";
import { SessionLocks, sessionLockTimeoutMs } from "./sessions/locks.ts";
import { StateStore } from "./sessions/store.ts";
import { startTopics } from "./topics/start.ts";
import { defaultProbe } from "./triggers/evaluate.ts";
import { DataTriggerStore } from "./triggers/store.ts";
import { DataTriggerWatcher } from "./triggers/watcher.ts";
import { PREFLIGHT_OK, markDaemonReady } from "./util/daemon-restart.ts";
import { dataFolderProblem, prepareDataFolder, strayDatabasesNote } from "./util/data-migrate.ts";
import { every, guarded, surviveStrayRejections } from "./util/every.ts";
import { runLogJanitor } from "./util/log-files.ts";
import { onSyncSpawn, withoutProcessLog } from "./util/log-instrument.ts";
import { installLogSink } from "./util/log-sink.ts";
import { log } from "./util/log.ts";
import { runCommand } from "./util/run-command.ts";
import { mayUseWebsite } from "./webchat/admission.ts";
import { WebChannel } from "./webchat/channel.ts";
import { mediumWhileRunning } from "./webchat/note.ts";
import { makeWebsiteOffer } from "./webchat/offer.ts";
import type { PlainKeeper } from "./webchat/plain/keeper.ts";
import { plainAsker, startPlainWords } from "./webchat/plain/start.ts";
import { signInNoticesFor } from "./webchat/sign-in-notices.ts";
import { attachWebTranscript } from "./webchat/transcript.ts";

const CURSOR_KEY = "imessage_rowid";

async function main() {
  const bootStartedMs = Date.now();
  const config = loadConfig();
  {
    const missing = missingStorage(process.cwd());
    if (missing.length > 0) throw new Error(`storage disk not mounted: ${missing.join("; ")}`);
  }
  // Asked whether it would start, not to start (util/daemon-restart.ts).
  // Getting this far means every module loaded; what remains is the checks
  // that refuse a start. Nothing above or here writes anything, and this
  // returns before the first thing that does.
  if (process.env.EDMUND_PREFLIGHT === "1") {
    const problem = dataFolderProblem(resolve(config.paths.data_dir));
    if (problem) throw new Error(problem);
    console.log(PREFLIGHT_OK);
    return;
  }
  // Private umask and a sweep of what is already on disk: databases, logs,
  // secrets and the persona directory are for this account only.
  {
    const report = hardenHarnessPermissions(
      process.cwd(),
      resolve(config.paths.data_dir),
      resolve(config.paths.logs_dir),
    );
    if (report.errors.length > 0)
      console.warn("[boot] permission hardening", report.errors.join("; "));
  }
  // Before anything opens a database: a folder in the old layout is moved by
  // hand, with the services stopped, never guessed at.
  const strayDatabases = prepareDataFolder(resolve(config.paths.data_dir));
  // Build the integration registry from [integrations] before anything asks
  // for tools or runtimes.
  initRegistryFromConfig(config);
  // Under launchd the terminal is a file: printing there as well wrote every
  // line twice. With a terminal attached (`bun src/main.ts`) lines still print.
  // Every process this one starts logs to the same folder.
  process.env.EDMUND_LOGS_DIR = resolve(config.paths.logs_dir);
  const logPath = installLogSink(resolve(config.paths.logs_dir), "", "daemon.log", {
    echo: "tty",
    rotate: true,
    retentionDays: config.logs.retention_days,
  });
  console.log(`[edmund-harness] logging to ${logPath}`);
  if (strayDatabases.length > 0) console.warn(strayDatabasesNote(strayDatabases));
  // A stopped main thread is a call nobody is on: see boot/loop-lag.ts.
  // Started here, before the rest of the boot, so that a boot step that
  // holds the thread is reported like anything else that does. Until
  // 2026-11-26 it started after recall was wired, and the 37 s every start
  // spent there never appeared in any log.
  const loopLag = new LoopLagMonitor({
    onCall: anyVoiceLive,
    report: ({ ms, onCall }) =>
      console.warn(`[loop] main thread stopped ms=${ms}${onCall ? " during_call=true" : ""}`),
    onWindow: (window) => {
      const { text, warn } = describeWindow(window);
      if (warn) console.warn(text);
      else console.log(text);
    },
  });
  onSyncSpawn((command, ms) => loopLag.noteSyncSpawn(command, ms));
  loopLag.start();
  // Before the control socket is served and before catch-up replays anything:
  // a worker the last daemon left running would deliver the same turn again.
  await guardTurnWorkers(config.paths.data_dir);
  clearAbandonedTurnSends(config.paths.data_dir);

  const agentStore = new AgentStore(config.paths.data_dir);

  // Export keys into the daemon's own env so modules (transcribe-inbound,
  // etc.) that use openai-http can read them. MCP subprocesses still get
  // their own copy via toolEnv().
  process.env.EDMUND_OPENAI_KEY = config.keys.openai;
  process.env.EDMUND_GEMINI_KEY = config.keys.gemini;
  process.env.EDMUND_ELEVENLABS_KEY = config.keys.elevenlabs;
  // Sub-agent runners (spawn.ts → agent-runner.ts) read this so the whole
  // agent tree uses the same effort level as the main session.
  process.env.EDMUND_EFFORT = config.claude.effort;
  process.env.EDMUND_AGENT_EFFORT = config.claude.agent_effort ?? config.claude.effort;
  // Satellite one-shots (maintainer, ghost, judge, curator) have their own
  // knob and never inherit the turn effort; see [claude] background_effort.
  if (config.claude.background_effort) {
    process.env.EDMUND_BACKGROUND_EFFORT = config.claude.background_effort;
  } else {
    Reflect.deleteProperty(process.env, "EDMUND_BACKGROUND_EFFORT");
  }
  if (config.codex?.context_window_tokens) {
    process.env.EDMUND_CODEX_CONTEXT_WINDOW_TOKENS = String(config.codex?.context_window_tokens);
  } else {
    Reflect.deleteProperty(process.env, "EDMUND_CODEX_CONTEXT_WINDOW_TOKENS");
  }
  const chatDb = new ChatDb(config.paths.chat_db);
  // Own the bridge into Messages, and serve it to the rest of the harness.
  //
  // This is the only surface onto Messages. The supervisor keeps it up —
  // relaunching Messages when nothing else will, and noticing when the injected
  // side stops answering while the socket stays open, which is the failure no
  // amount of retrying a send can detect. Started before the watcher so inbound
  // events have something to attach to.
  //
  // Two things this replaces outright. There is no self-echo check against
  // chat.db to guess whether a timed-out send actually landed: every send now
  // carries an idempotency key, so a repeat returns the original result instead
  // of a second bubble. And there is no duplicate-instance sweeper: the injected
  // code announces its pid and a second instance is refused rather than left to
  // double every message.
  await startBridge({
    healthIntervalMs: config.imessage_send.health_interval_ms,
    healthTimeoutMs: config.imessage_send.health_timeout_ms,
    blockSelfSends: config.imessage_send.block_self_sends,
  });
  const bridgeControl = await serveBridgeControl(controlSocketPath(config.paths.data_dir));
  const state = new StateStore(config.paths.data_dir);
  // Keep the per-message routing record bounded — 30 days is well beyond the
  // recovery look-back window, so older rows can never affect a recovery decision.
  state.pruneRouting(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const repairedGuids = state.repairDmChatGuids((handle) => dmChatGuid(chatDb, handle));
  if (repairedGuids > 0) console.log(`[boot] repaired ${repairedGuids} DM chat guid(s)`);
  const crons = new CronStore(config.paths.data_dir);
  const addressBook = new AddressBook();
  const contacts = new ContactBook(
    config.contacts,
    addressBook,
    new LearnedNames(config.paths.data_dir),
  );
  // Keyed guest access: activations, vouches, buffered unknown-sender
  // messages, caps. Shares state.db (the GhostPrefsStore pattern).
  const guests = new GuestStore(config.paths.data_dir);
  // A DM session whose handle resolves to a guest tier (or to nothing at
  // all) is excluded from proactive machinery — ghost outreach, enrollment.
  // The allowlist wins: a vouched handle that is ALSO allowlisted stays a
  // full operator session. Somebody blocked is left alone as well.
  const isLeftAlone = (key: SessionKey): boolean => {
    if (isBlocked(key)) return true;
    if (!config.guest_access.enabled || !isDmSession(key)) return false;
    return resolveDmTier(chatIdFromKey(key), config, guests) !== "operator";
  };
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
  // Named so the SMS block below can attach its transcript reader once the
  // channel is up (the same late wiring deps.sms gets).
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
  // Set once the SMS channel is up (below): how the sweep learns of a reply
  // on the text-message line, which chat.db never sees.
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
  const echoes = new EchoCache();
  const maintenanceDeps: MaintenanceDeps = {
    config,
    state,
    chatDb,
    contacts,
    crons,
    isExcludedSession: isLeftAlone,
  };
  const personMaintainer = new PersonMaintainer(maintenanceDeps);
  // Pages built unasked for an interest someone keeps coming back to
  // (src/ideation/). Reply-triggered like the maintainer; built only when
  // [ideation] is on, so a deployment without it creates nothing.
  const ideationObserver = config.ideation.enabled
    ? new IdeationObserver({
        config,
        chatDb,
        contacts,
        store: new IdeationStore(config.paths.data_dir),
        agents: agentStore,
        // Its own handle on the transcript: the channel's store is made
        // further down, and this only reads.
        sms: config.sms.enabled ? new SmsStore(config.paths.data_dir) : null,
        isExcludedSession: isLeftAlone,
      })
    : undefined;
  // Cross-conversation skill curation. Unlike the person maintainer this is
  // not reply-triggered — its whole premise is the pattern no single
  // conversation can see — so it runs on a wall clock and persists its own
  // last-run stamp, which is what keeps a daemon that restarts twice a day
  // from getting two passes out of it.
  const skillCurator = new SkillCurator({
    config,
    dataDir: config.paths.data_dir,
    skillsRoot: resolve(import.meta.dir, "..", "skills"),
    dbPath: resolve(config.paths.data_dir, "state", config.skills_marketplace.installed_db),
    consentDbPath: resolve(config.paths.data_dir, "state", config.public_skills.consent_db),
    contacts,
    chatDb,
  });
  skillCurator.start();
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
  // Guest gate context for shouldAccept: the store plus the activation
  // alert ("<label> key activated by <handle>").
  const guestGate = guestGateFor(guests, alert);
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
  // Per-person generation credits: apply any top-up the dashboard did not,
  // and once a day check that the OpenRouter account can cover every
  // wallet's balance. Inert unless [credits].enabled.
  const creditsMaintenance = startCreditsMaintenance({ config, alert });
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
  // The Claude CLI updates underneath on purpose; a canary on each new
  // version alerts the operator if the update broke a path Edmund relies on.
  if (backendForModel(config.claude.model) === "claude") {
    startCliWatch({ dataDir: config.paths.data_dir, model: config.claude.model, alert });
  }
  const locks = new SessionLocks({
    // Liveness lease, not a wall-clock cap: the Claude worker heartbeats
    // the lock on every stream event, so an actively-working turn (however
    // long — a 40-minute video edit is legitimate) holds its lock until it
    // finishes. This ceiling only fires after that long with NO liveness
    // signal at all — and the worker's own idle timeout (1×, which actually
    // tears the subprocess down) fires first for worker hangs, so tripping
    // this means something outside a worker turn is genuinely wedged.
    // See sessionLockTimeoutMs.
    defaultTimeoutMs: sessionLockTimeoutMs(config.claude.timeout_seconds * 1000),
    onTimeout: (key, elapsedMs, timeoutMs) => {
      void alert.notify({
        category: "session lock stalled",
        error: `no liveness signal for ${Math.round((timeoutMs ?? 0) / 1000)}s (held ${Math.round(elapsedMs / 1000)}s total) — lock released, session unwedged`,
        context: { session: key },
      });
    },
  });
  const startCursor = state.getCursor(CURSOR_KEY, highWaterMark(chatDb));
  banner(config, startCursor, {
    addressBookSize: addressBook.size(),
    alertsTo: alert.enabled() ? config.alerts.operator_handle : null,
  });

  // Self-check: verify persona/* and skills/* are discoverable. If anything
  // is missing or empty, the daemon still starts — but the warning lines in
  // daemon.log let the operator spot it before the first conversation goes
  // sideways ("why is Edmund ignoring his persona?").
  const loadout = checkLoadout(
    config.claude.model,
    config.claude.agent_model,
    cliModelRoles(config),
  );
  console.log(formatLoadoutReport(loadout));
  const qosWarning = throttledQosWarning(schedulingPriority());
  if (qosWarning) console.warn("[boot] qos", qosWarning);

  const activeSessions = new Set<SessionKey>();
  const turnControllers = new Map<SessionKey, AbortController>();

  const settledBeside = new SettledBeside({
    pathFor: subjectPathForSession,
    lastCompactAtMs: (sessionKey) => state.getLastCompactAtMs(sessionKey as SessionKey),
    coverage: (sessionKey) =>
      subjectCoverage(
        snapshotPathFor(config.paths.data_dir, sessionKey),
        state.getLastCompactAtMs(sessionKey),
      ),
  });

  // The security watch (src/watch/): started before any worker can be, so
  // that the first one already reports its tool calls to it.
  const watchRuntime = startWatch({
    config,
    dataDir: resolve(config.paths.data_dir),
    repoRoot: REPO_ROOT,
    alert,
    chatDb,
    contacts,
    interruptTurn: (sessionKey, reason) => {
      const controller = turnControllers.get(sessionKey);
      if (!controller || controller.signal.aborted) return false;
      controller.abort(reason);
      return true;
    },
    chatGuidsOf: (sessionKey) => chatGuidsForSession(sessionKey, chatDb, contacts),
    configPath: resolve("./config.toml"),
    logsDir: resolve(config.paths.logs_dir),
    helperPosts: (sessionKey) => takePosts(agentStore, sessionKey),
    // What this conversation has settled, beside the result that names it.
    annotate: (sessionKey, call, response) => {
      const shown = settledBeside.note(
        sessionKey,
        call.tool,
        call.input,
        response,
        activeFreshRun(sessionKey),
      );
      if (!shown) return null;
      log.info("settled", "settled shown", {
        session: sessionKey,
        tool: call.tool,
        entries: shown.entries.map((e) => `${e.date} [${e.status}] ${e.about}`),
        archived: shown.entries.filter((e) => e.archived).length,
      });
      return shown.note;
    },
  });

  const recall = wireRecall({ config, state, chatDb, contacts, onOutage: onRecallOutage });

  // Dump claude-pool stats to disk every 30s so the dashboard (running in
  // a different process) can show live worker counts and miss rate. The
  // pool itself only logs every 10 min — too coarse for an operator UI.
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
  if (typeof peopleKickTimer.unref === "function") peopleKickTimer.unref();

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
  if (typeof poolStatsTimer.unref === "function") poolStatsTimer.unref();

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

  // What each conversation has been about: shown to Edmund when an old one
  // comes up again, and a page on the website. Inert unless [topics].enabled.
  const topics = startTopics(config, chatDb, contacts, (key) =>
    state.getLastCompactAtMs(key as SessionKey),
  );

  const deps: Deps = {
    config,
    state,
    contacts,
    echoes,
    chatDb,
    alert,
    crons,
    guests,
    activeSessions,
    turnControllers,
    ghostObserver,
    personMaintainer,
    ideationObserver,
    autoRecall: recall.autoRecallClosure,
    settledNamed: (sessionKey, text) => {
      const shown = settledBeside.forMessage(sessionKey, text);
      if (!shown) return null;
      log.info("settled", "settled shown", {
        session: sessionKey,
        tool: "(incoming message)",
        entries: shown.entries.map((e) => `${e.date} [${e.status}] ${e.about}`),
        archived: shown.entries.filter((e) => e.archived).length,
      });
      return shown.note;
    },
    topicsFor: topics?.noteFor,
    websiteOffer: config.webchat.enabled
      ? makeWebsiteOffer({ config, dataDir: config.paths.data_dir, chatDb })
      : undefined,
    suggestSkills: makeSkillSuggester({
      config,
      dataDir: config.paths.data_dir,
      lastRestart: (sessionKey) => state.getLastCompactAtMs(sessionKey),
    }),
    locks,
  };
  // A thread set aside while turns ran on the other CLI is shown what it
  // missed when it is carried on: this is what reads that.
  wireThreadGap(deps, config.paths.data_dir);
  // A section of the prompt kept to some people reaches a group only when
  // everyone in it is one of them.
  setGroupMembers((chatGuid) => getGroupParticipants(chatDb, chatGuid));

  // ── The website ───────────────────────────────────────────────────────
  // Inert unless [webchat].enabled: no store, no listener, no tools. A person
  // writes there in their own DM session; see src/webchat/channel.ts. The
  // site itself is served by the dashboard process (dashboard/server/chat/).
  // His notes and task names in plain words, for whoever has the page open.
  let plainWords: PlainKeeper | null = null;
  const askPlain = config.webchat.enabled ? plainAsker(config) : null;
  const signInNotices = signInNoticesFor(config, async (key, text) => {
    const chatGuid = state.getSession(key)?.chatGuid || `any;-;${chatIdFromKey(key)}`;
    const to = { to: chatIdFromKey(key), isGroup: false };
    return (await deliverReply({ ...to, chatGuid, text }, config, echoes)).sent > 0;
  });
  const website = config.webchat.enabled
    ? new WebChannel({
        askPlain,
        dataDir: config.paths.data_dir,
        maxMessageChars: config.webchat.max_message_chars,
        admits: (key) => mayUseWebsite(config, key),
        chatGuidFor: (key) => state.getSession(key)?.chatGuid,
        deliver: (key, msg) => deliverToSession(key, msg),
        interrupt: (key) => {
          const controller = turnControllers.get(key);
          if (!controller || controller.signal.aborted) return false;
          controller.abort("stopped from the website");
          return true;
        },
        presentable: (key, text, unchecked) =>
          watchRuntime.watch.mayShow(key, unchecked) ? sanitizeOutbound(text) : null,
        // The watch's own words are read from texts only: a browser left open
        // must not be able to answer an alert.
        notHere: (key, text) =>
          /^\s*lockdown(\s+off)?[\s.!]*$/i.test(text) && watchRuntime.operatorSaid(key, text)
            ? "LOCKDOWN works only as a text. Send it to Edmund in Messages."
            : null,
        opened: (key) => {
          topics?.opened(key);
          return plainWords?.opened(key);
        },
        announceDevice: () => void signInNotices?.sendOwed(),
      })
    : null;
  if (website && askPlain) {
    plainWords = startPlainWords(config, website.store.db, { agents: agentStore, crons }, askPlain);
  }
  if (website) {
    attachWebTranscript(chatDb, config, config.paths.data_dir);
    setWebsiteDeliverer((key, markdown) => website.reply(key, markdown));
    deps.website = website;
  }
  const runTurn: BatchHandler = website
    ? website.track((key, batch) => handleBatch(key, batch, deps))
    : (key, batch) => handleBatch(key, batch, deps);

  // Late-bound: the Grok channel is built after the pipeline it feeds.
  let grokRelay: GrokRelay | null = null;
  const pipeline = new SessionPipeline({
    debounceMs: config.behavior.debounce_ms,
    voiceDebounceMs: config.behavior.voice_debounce_ms,
    maxMs: config.behavior.debounce_max_ms,
    captionedAttachmentMs: config.behavior.attachment_debounce_ms,
    bareAttachmentMs: config.behavior.bare_attachment_debounce_ms,
    // trackGrokTurns lets the Grok channel know when a turn holding one of its
    // requests ends; a batch without one passes straight through.
    handler: trackGrokTurns(
      (key, batch) => runTurn(key, batch).finally(() => topics?.said(key)),
      () => grokRelay,
    ),
    // The person may still be typing; the search their message will need
    // starts now, in the recall process.
    // Not on a call: a call's turns do not recall (`wantsAutoRecall`).
    onHeld: (key, held) => {
      if (!voiceBindingFor(key)) recall.prepare(queryTextAhead(held, config.identity.names));
    },
    locks,
  });
  deps.pipeline = pipeline;

  // ── Grok channel (the car's voice assistant) ───────────────────────────
  // Inert unless [grok].enabled. A remote MCP listener (loopback, behind a
  // tunnel, token-gated) whose one tool runs a real turn in the owner's ordinary
  // iMessage DM session; the reply is returned on the line, or texted if it
  // runs long or the line has given up. See src/grok/relay.ts.
  let grokRuntime: { stop: () => void } | null = null;
  if (config.grok.enabled) {
    const grokChannel = createGrokChannel({
      config,
      pipeline,
      contacts,
      chatGuidFor: (sessionKey) => state.getSession(sessionKey)?.chatGuid,
      turnRunning: (sessionKey) => locks.isBusy(sessionKey) || pipeline.queuedCount(sessionKey) > 0,
    });
    if (grokChannel) {
      grokRelay = grokChannel.relay;
      setGrokDeliverer((text, msgGuids) => grokChannel.relay.capture(text, msgGuids));
      grokRuntime = {
        stop: () => {
          setGrokDeliverer(null);
          grokChannel.stop();
        },
      };
    }
  }

  // ── SMS channel (Twilio) ──────────────────────────────────────────────
  // Inert unless [sms].enabled — no routes, no deliverer, no store. The
  // channel is the mirror pattern for a second time: synthetic inbounds on
  // the shared pipeline, a deliverer registered with channels/deliver.ts,
  // and history/roster provided to the envelope through deps.sms. Inbound
  // arrives only via the daemon's loopback webhook listener behind the named
  // Cloudflare tunnel, and every request is signature-validated before it is
  // believed. See src/sms/channel.ts for the routing truths.
  let smsRuntime: { stop: () => void } | null = null;
  if (config.sms.enabled) {
    const resolved = await resolveTwilioCreds();
    if (!resolved) {
      console.warn("[sms] enabled but Twilio credentials unresolved — channel not started");
    } else if (!config.sms.from) {
      console.warn("[sms] enabled but sms.from (our E.164) is unset — channel not started");
    } else {
      const smsChannel = createSmsChannel({
        config,
        creds: resolved.creds,
        pipeline,
        dataDir: config.paths.data_dir,
        ownNumber: config.sms.from,
        // "Known" = the operator can put a name to the number, via config
        // contacts or the macOS address book. The admission gate when no
        // explicit allowlist is configured.
        isKnownSender: (h) => contacts.displayName(h) !== null,
        describeSender: (h) => contacts.label(h),
        // A held text is reported in the operator's own conversation, as a
        // system event the assistant answers: it says who texted and can be
        // told to let them in. With no such conversation the alert path
        // carries the bare fact instead.
        notifyOperator: (text) => {
          const operator = config.alerts.operator_handle.trim();
          const key = operator ? `imessage:dm:${contacts.canon(operator)}` : null;
          if (key && state.getSession(key)) {
            crons.create({
              sessionKey: key,
              systemEvent: text,
              schedule: { kind: "once", atMs: Date.now() },
              gracePeriodMs: null,
            });
            return;
          }
          void alert.notify({
            category: "sms-held",
            error:
              "A text to the SMS line was held: the sender is not admitted. `edmund logs` has it.",
          });
        },
        statusCallbackUrl: config.sms.public_base_url
          ? `${config.sms.public_base_url.replace(/\/+$/, "")}/sms/status`
          : undefined,
      });
      setSmsDeliverer(smsChannel.deliverer);
      smsFirstInboundAfter = (id, sinceMs) => smsChannel.store.firstInboundAfter(id, sinceMs);
      deps.sms = smsChannel.depsProviders;
      ghostDeps.sms = smsChannel.depsProviders;
      maintenanceDeps.sms = smsChannel.depsProviders;
      // Public origin resolution: an explicit public_base_url (a stable named
      // tunnel, someday) wins; otherwise the quick-tunnel URL file written by
      // run-sms-tunnel.sh is read PER REQUEST, because that hostname rotates
      // on every tunnel restart and a boot-time snapshot would go stale.
      const tunnelUrlFile = `${config.paths.data_dir}/run/sms-tunnel-url`;
      const publicBase = (): string | null => {
        if (config.sms.public_base_url) return config.sms.public_base_url;
        try {
          const url = readFileSync(tunnelUrlFile, "utf8").trim();
          return url.startsWith("https://") ? url : null;
        } catch {
          return null;
        }
      };
      // Self-healing: whenever the tunnel URL changes (boot, churn, restart),
      // re-point Twilio's Conversations webhook at it. ensureTwilioWebhooks
      // memoizes the applied URL, so the interval is a cheap file read.
      const repoint = async () => {
        const base = publicBase();
        if (base)
          await ensureTwilioWebhooks({
            creds: resolved.creds,
            publicBase: base,
            number: config.sms.from!,
          });
      };
      guarded("repoint the SMS webhook", repoint)();
      const smsRepointInterval = every(60_000, "repoint the SMS webhook", () => repoint());
      // Cost reconciliation: sweep Twilio's billing records for posted prices
      // and fan-out children, true-up the sms ledger, forward actuals to
      // spend.db, and say where spend stands. 15 min matches how slowly
      // Twilio posts prices; the boot run backfills anything missed while
      // the daemon was down.
      const smsReconcile = async () => {
        const { reconcileSmsCosts } = await import("./sms/costs.ts");
        const r = await reconcileSmsCosts({
          creds: resolved.creds,
          store: smsChannel.store,
          dataDir: config.paths.data_dir,
          ownNumber: config.sms.from!,
        });
        if (!r) return;
        const midnight = new Date();
        midnight.setHours(0, 0, 0, 0);
        const day = smsChannel.store.spendSummary(midnight.getTime());
        const unrec = day.unreconciled ? `, ${day.unreconciled} awaiting posted price` : "";
        const found = r.discovered ? ` — discovered ${r.discovered} fan-out/out-of-band` : "";
        console.log(
          `[sms] spend today: $${day.totalUsd.toFixed(4)} (${day.inCount} in / ${day.outCount} out${unrec})${found}`,
        );
      };
      guarded("reconcile SMS costs", smsReconcile)();
      const smsReconcileInterval = every(15 * 60_000, "reconcile SMS costs", () => smsReconcile());
      const smsServer = startSmsServer({
        port: config.sms.webhook_port,
        authToken: resolved.webhookAuthToken,
        publicBaseUrl: publicBase,
        onConversationMessage: smsChannel.onMessageAdded,
        onStatus: (p) => {
          const st = p.MessageStatus ?? p.SmsStatus ?? "?";
          // "sent" is a claim; these two are the truth arriving later.
          if (st === "undelivered" || st === "failed") {
            console.warn(
              `[sms] delivery failed sid=${p.MessageSid} status=${st} code=${p.ErrorCode ?? "?"}`,
            );
          }
        },
      });
      smsRuntime = {
        stop: () => {
          clearInterval(smsReconcileInterval);
          clearInterval(smsRepointInterval);
          setSmsDeliverer(null);
          smsServer.stop();
          smsChannel.stop();
          smsChannel.store.close();
        },
      };
    }
  }

  let shuttingDown = false;
  const scheduler = new Scheduler({
    store: crons,
    onFire: (job, context) =>
      fireJob(
        job,
        config,
        state,
        echoes,
        alert,
        locks,
        crons,
        ghostPrefs,
        (key, guid, sinceMs) => wakeThread(key, guid, deps, sinceMs),
        {
          chatDb,
          smsHistory: deps.sms?.history,
          cutOff: context.cutOff,
          takeWaiting: context.takeWaiting,
          stopping: () => shuttingDown,
          queuedCount: (key) => pipeline.queuedCount(key),
          website,
        },
      ),
    onError: (err) =>
      log.error("sched", "a scheduled job failed outside its own handling", {
        err: err instanceof Error ? (err.stack ?? err.message) : String(err),
      }),
  });
  // First, so that whoever was let back in while the daemon was down is known
  // before their jobs run and their backlog is read.
  const blockedWatch = watchBlocked(config.paths.data_dir, turnControllers);
  // Before anything new can fire: whatever is still on record as in flight
  // was cut off by the last stop.
  replayCutOffFires({ store: crons, relaunch: (job, context) => scheduler.relaunch(job, context) });
  scheduler.start();

  // Safety-net: external processes (the per-turn MCP server subprocess,
  // agent-runner, recovery sweeper, etc.) can insert cron rows directly via
  // their own CronStore handle. The daemon's scheduler only rearms on its
  // own fireDue cycle or explicit poke, so those inserts would sit unseen.
  // A 2s heartbeat caps the worst-case latency at 2s — matters most for
  // relays from `send_to_user`, which want to fire as soon as the inserting
  // MCP turn finishes. (Was 15s; cron-fire is one nextDue() + clock check
  // when idle, so the extra ticks are essentially free.)
  const externalPoke = every(2_000, "look for due jobs", () => scheduler.poke());

  // Integration runtimes (the printer's watch loop, RadarOmega freshness
  // watchdog, the mirror bridge, …). Each package declares its runtime in
  // `manifest.yaml`; the registry imports and starts only the ones installed
  // AND enabled, so this block does not name any specific integration and an
  // absent package is simply a no-op.
  //
  // `fireSystemEvent` is the shared wake path: a watcher inserts a one-shot
  // cron row and pokes the scheduler, which picks it up within ~2s. That is
  // the same mechanism agent completions use — integrations get no private
  // route into a session.
  const integrationRuntimes = await startIntegrationRuntimes({
    config,
    isBusy: () => daemonBusy(locks),
    fireSystemEvent: (sessionKey, systemEvent, opts) => {
      crons.create({
        sessionKey,
        systemEvent,
        schedule: { kind: "once", atMs: Date.now() + 1000 },
        attachImages: opts?.attachImages,
      });
      scheduler.poke();
    },
    // Channel capabilities. Granted to integrations that are a conversational
    // medium (the mirror) rather than a tool surface: they need to push turns
    // through the pipeline, interrupt one mid-flight, watch the model's
    // lifecycle, and register as a delivery target. A tool-only integration
    // never receives these.
    channel: {
      pipeline,
      interruptTurn: (sessionKey, reason) => {
        const controller = turnControllers.get(sessionKey);
        if (!controller || controller.signal.aborted) return false;
        controller.abort(reason);
        return true;
      },
      addToTurn: injectIntoRunningTurnAndConfirm,
      setLifecycle: (lifecycle) => {
        deps.mirrorLifecycle = lifecycle as typeof deps.mirrorLifecycle;
      },
      prepareTurn: (sessionKey, fromHandle) => {
        void prepareChannelTurn(sessionKey, fromHandle, { config, state, contacts });
      },
      setDeliverer: (deliver) => {
        void import("./channels/deliver.ts").then(({ setMirrorDeliverer }) =>
          setMirrorDeliverer(deliver as Parameters<typeof setMirrorDeliverer>[0]),
        );
      },
    },
  });

  // Data-trigger watcher: model-authored watch conditions (URL probes or
  // JS evaluated inside the live RadarOmega app) checked here for free;
  // the model is invoked via one-shot cron only when a condition fires.
  let dataTriggerWatcher: DataTriggerWatcher | null = null;
  let dataTriggerStore: DataTriggerStore | null = null;
  if (config.triggers.enabled) {
    dataTriggerStore = new DataTriggerStore(config.paths.data_dir);
    dataTriggerWatcher = new DataTriggerWatcher({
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
        scheduler.poke();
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
  }

  // Size gate for person files, group files and SOUL.md: shrink any
  // oversized live file by moving its oldest dated bullets to the
  // append-only archive (indexed + searchable — nothing deleted). Runs once
  // at boot; the maintainer re-runs it per file after each append, and
  // appendSelfNote after each self-note.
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
      scheduler.poke();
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

  const bgJobStore = new BgJobStore(config.paths.data_dir);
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
  // Recovery catch-up: if a backlog piled up while the daemon was down, coalesce it per chat
  // into ONE turn each (bounded concurrency) and tell the model it was offline — instead of
  // replaying message-by-message, which fired one reply per missed message (group-chat spam)
  // and swamped the worker pool on recovery. The live watcher starts from the post-catch-up
  // cursor as soon as the backlog is read, NOT when its turns finish: waiting for them kept
  // every chat silent for 87 minutes on 2026-09-24 behind two long turns in one DM. A live
  // message for a chat whose catch-up turn hasn't started joins that turn (routeAccepted).
  // The missed-name check for groups. One instance serves both inbound paths
  // (catch-up below, the live watcher after it) so the daily cap is shared.
  const addressChecker = new AddressChecker({ config, chatDb, contacts });
  let watchCursor = startCursor;
  let catchUp: CatchUp | null = null;
  if (config.behavior.catchup_on_boot !== false) {
    try {
      catchUp = await runCatchUp({
        deps,
        locks,
        startCursor,
        concurrency: config.behavior.catchup_concurrency ?? 3,
        addressChecker,
      });
      watchCursor = catchUp.cursor;
      state.setCursor(CURSOR_KEY, watchCursor);
    } catch (err) {
      console.error("[catchup] recovery catch-up failed; falling back to live replay", err);
    }
  }

  // Recovery loops start strictly AFTER catch-up has drained. Wiring them
  // earlier let the sweeper (and the fallback-notice sweep) race the boot
  // backlog: a chat whose coalesced catch-up turn was still queued looked
  // "stuck" — old unanswered inbound, no lock held yet — so recovery fired
  // a second model turn (double reply) and the fallback sweep could spray
  // "still on it" notices across every backlogged thread at boot. The live
  // watcher does not wait for this; only the recovery loops do.
  let recoveryTimers: ReturnType<typeof wireRecovery> | null = null;
  let restartWatch: ReturnType<typeof startRestartWatch> | null = null;
  const startRecovery = (): void => {
    if (shuttingDown) return;
    recoveryTimers = wireRecovery({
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
      recentThread: (key, guid, sinceMs) => wakeThread(key, guid, deps, sinceMs),
      onWakeUp: () => scheduler.poke(),
    });
  };
  if (catchUp) void catchUp.drained.then(startRecovery);
  else startRecovery();

  /**
   * Hand a message to its session: shown to a turn already running there
   * (and parked behind it), or queued for a turn of its own. Shared by texts
   * and FaceTime utterances, so a caller's words take exactly the path a
   * text would: mid-turn showing, barge-in and coalescing included.
   */
  const deliverToSession = (key: SessionKey, msg: InboundMessage): void => {
    if (leftUnanswered(key, msg)) return;
    if (activeSessions.has(key)) {
      const bargeIn = isBargeIn(msg.text);
      // Shown to the running turn at its next tool step, so the model can
      // answer it now instead of when the turn ends (mid-turn.ts). Parked as
      // well: the turn's end drops it if the model saw it, and answers it if
      // not or if the turn failed.
      // With coalescing off the next turn owns this message unconditionally.
      // Injecting it as well would ask for two answers.
      const shown =
        bargeIn || !config.behavior.coalesce_pending
          ? null
          : showToRunningTurn(key, msg, {
              label: (handle) => contacts.label(handle),
              parent: (guid) => lookupReplyContext(chatDb, guid, msg.chatGuid),
              inject: injectIntoRunningTurn,
              medium: mediumWhileRunning(msg, website?.isAnswering(key) ?? false),
            });
      writePending(key, msg, config.paths.data_dir, shown ?? undefined);
      // Barge-in: a clear cancel/redirect aborts the in-flight turn NOW
      // instead of letting doomed work finish (or a slow tool chain run
      // minutes past a "stop"). The abort path disposes the old batch
      // (ack-covered — user superseded it) and handleBatch's finally
      // re-enqueues this parked message as its own fresh turn, so the
      // model answers the cancel/pivot in seconds.
      if (bargeIn) {
        const controller = turnControllers.get(key);
        if (controller && !controller.signal.aborted) {
          console.log(
            `[barge-in] aborting in-flight turn for ${key}: "${(msg.text ?? "").slice(0, 80)}"`,
          );
          controller.abort(`user barge-in: ${(msg.text ?? "").slice(0, 80)}`);
        }
      }
      // With the coalesce gate on, the parked message is folded into the
      // current turn's reply (or re-enqueued by the gate if the model
      // keeps its draft). With the gate off, fall back to legacy behavior:
      // it becomes the next proper turn.
      if (config.behavior.coalesce_pending) {
        return;
      }
    }
    // A new turn's recall runs when the debounce window closes; load the
    // embedding model meanwhile if it was released (embed-provider.ts warm).
    recall.warm();
    pipeline.enqueue(key, msg);
  };

  // Everything after the gate: which session owns the message, durable ack,
  // park-or-enqueue. It never moves the watcher cursor; the watcher does,
  // once this returns. The address check calls it too, for an un-named group
  // message the models judged to be for the assistant, after the cursor has moved on.
  // Not through routeAccepted: nobody is waiting for this, so there is no
  // routing record and no durable ack for recovery to answer it from later.
  const chipIn = new ChipIn({
    config,
    chatDb,
    busy: (msg) => activeSessions.has(sessionKeyFor(msg, contacts)),
    join: (msg) => {
      const key = sessionKeyFor(msg, contacts);
      if (!leftUnanswered(key, msg)) pipeline.enqueue(key, msg);
    },
  });

  const routeAccepted = (msg: InboundMessage): void => {
    const key = sessionKeyFor(msg, contacts);
    website?.textArrived(key, msg.timestampMs);

    // An operator's answer to a security alert (OK, UNDO, LOCKDOWN) is
    // acted on here and never becomes a turn: it has to work when the model
    // is the thing that went wrong.
    const forWatch = msg.isGroup ? null : watchRuntime.operatorSaid(key, msg.text);
    if (forWatch) {
      log.info("watch", "the operator answered the watch", { session: key });
      void (async () => {
        let text: string;
        try {
          text = await forWatch();
        } catch (err) {
          text = `That did not work: ${(err as Error).message}`;
        }
        await deliverReply(
          // Pinned: an unpinned DM send resolves to note-to-self.
          { to: chatIdFromKey(key), isGroup: false, text, chatGuid: msg.chatGuid },
          config,
          echoes,
        ).catch(() => {});
      })();
      return;
    }

    // On-demand Cloudflare dashboard tunnel trigger for the operator DM
    if (!msg.isGroup && msg.fromHandle && config.alerts.operator_handle) {
      const normSender = normalizeHandle(msg.fromHandle);
      const normOperator = normalizeHandle(config.alerts.operator_handle);
      if (normSender === normOperator && msg.text.trim().toLowerCase() === "harness") {
        console.log(`[harness-trigger] operator requested dashboard tunnel`);
        void (async () => {
          try {
            await deliverReply(
              {
                to: chatIdFromKey(key),
                isGroup: false,
                text: "Bringing up mobile dashboard tunnel...",
                // Pinned: an unpinned DM send resolves to note-to-self.
                chatGuid: msg.chatGuid,
              },
              config,
              echoes,
            );

            const scriptPath = resolve(REPO_ROOT, "scripts/dashboard-tunnel.sh");
            const { stdout } = await execAsync(`bash ${scriptPath} up`);
            const url = stdout.trim();

            if (url?.startsWith("https://")) {
              await deliverReply(
                {
                  to: chatIdFromKey(key),
                  isGroup: false,
                  text: `Dashboard is live at:\n\n${url}\n\nThis tunnel will expire in 4 hours. Use your dashboard PIN to log in.`,
                  // Pinned: an unpinned DM send resolves to note-to-self.
                  chatGuid: msg.chatGuid,
                },
                config,
                echoes,
              );
            } else {
              throw new Error(url || "No URL returned");
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error(`[harness-trigger] failed to bring up tunnel:`, err);
            await deliverReply(
              {
                to: chatIdFromKey(key),
                isGroup: false,
                text: `Failed to bring up dashboard tunnel: ${errMsg}`,
                // Pinned: an unpinned DM send resolves to note-to-self.
                chatGuid: msg.chatGuid,
              },
              config,
              echoes,
            );
          }
        })();

        return;
      }
    }

    // Record which session owns this row so chat-scoped recovery / catch-up
    // (which share the physical DM thread) never replay a Wolf message into
    // edmund or vice-versa.
    state.recordRouting(msg.rowId, key);
    // Durable ack BEFORE the cursor can advance: until a turn answers this
    // row (handleBatch clears acks it covered), state.db holds enough to
    // rebuild it. A daemon killed inside the debounce window used to lose
    // the row forever (cursor already past it, no other durable record —
    // the 2026-07-19 10:21 incident); boot now replays ack survivors
    // through the catch-up coalescer. Throws propagate so the cursor stays
    // put and the watcher retries the row.
    if (config.behavior.durable_pending_ack) {
      state.writeInboundAck(msg.rowId, key, JSON.stringify(toPendingEntry(msg)));
    }
    // A chat still waiting for its boot catch-up turn takes this message into
    // that turn: routed on its own it could run first, answering the newest
    // message before the older backlog.
    if (catchUp?.absorb(key, msg)) return;
    deliverToSession(key, msg);
  };

  const stop = startWatcher({
    chatDb,
    chatDbPath: config.paths.chat_db,
    startCursor: watchCursor,
    source: config.imessage_watcher.source,
    onMessage: (msg) => {
      // Vouching: any traffic in a registered group — mentioned or not —
      // records every participant as vouched (co-membership is the
      // credential, not being replied to). Best-effort; a chat.db read
      // failure must not stall the inbound path.
      if (config.guest_access.enabled && msg.isGroup && !msg.fromMe) {
        const registered =
          config.allowlist.groups.length === 0 || config.allowlist.groups.includes(msg.chatGuid);
        if (registered) {
          try {
            guests.recordVouches(
              [msg.fromHandle, ...getGroupParticipants(chatDb, msg.chatGuid)].filter(Boolean),
              msg.chatGuid,
            );
          } catch (err) {
            console.warn(`[guest] vouch recording failed: ${(err as Error).message}`);
          }
        }
      }
      // Cursor only advances AFTER we've successfully accepted-and-routed the
      // row. If shouldAccept rejects it, that's still a definitive disposition
      // (drop), so advance. If pipeline.enqueue / writePending throws, we
      // leave the cursor in place — the next drain will retry the same row
      // and the watcher's onConsecutiveErrors alert will fire if it keeps
      // failing. Prevents the "silent message loss on enqueue failure" bug.
      if (!shouldAccept(msg, config, echoes, guestGate)) {
        if (!addressChecker.consider(msg, routeAccepted)) chipIn.consider(msg);
        state.setCursor(CURSOR_KEY, msg.rowId);
        return;
      }
      routeAccepted(msg);
      state.setCursor(CURSOR_KEY, msg.rowId);
    },
    onError: (err) => console.error("[watcher] error", err),
    onConsecutiveErrors: (count, lastError) => {
      void alert.notify({
        category: "watcher: inbound handler failing repeatedly",
        error: `${count} consecutive onMessage failures (rows are being dropped); last: ${
          lastError instanceof Error ? lastError.message : String(lastError)
        }`,
      });
    },
  });

  // FaceTime calls (src/calls/), off unless [facetime].enabled. A call runs
  // inside the caller's own conversation, so it uses the same inbound path a
  // text takes and the same wake-up path cron jobs and agents use.
  const callRuntime = await startCallRuntime({
    config,
    chatDb,
    contacts,
    deliverToSession,
    fireSystemEvent: (sessionKey, systemEvent) => {
      crons.create({ sessionKey, systemEvent, schedule: { kind: "once", atMs: Date.now() } });
      scheduler.poke();
    },
    expediteWakeUps: (sessionKey) => {
      if (crons.expedite(sessionKey, isResultEvent) > 0) scheduler.poke();
    },
    alert: (message) => void alert.notify({ category: "facetime", error: message }),
    state,
    activeSessions,
    turnControllers,
  });

  website?.replayQueued();
  signInNotices?.start();

  // The boot is done: messages are watched and the backlog is queued. Said in
  // a file, because whoever restarted this daemon is waiting to see it, and a
  // restart that was asked for is answered from here (boot/restart-watch.ts).
  {
    const dataDir = resolve(config.paths.data_dir);
    const wake = (sessionKey: string, systemEvent: string) => {
      crons.create({ sessionKey, systemEvent, schedule: { kind: "once", atMs: Date.now() } });
      scheduler.poke();
    };
    const ready = markDaemonReady(dataDir, bootStartedMs);
    surviveStrayRejections();
    console.log(`[edmund-harness] ready boot_ms=${ready.readyAtMs - bootStartedMs}`);
    const answered = reportRestartAtBoot({ dataDir, bootStartedMs, notify: wake });
    if (answered) {
      console.log(
        `[restart] back from a restart that was asked for id=${answered.id} down_ms=${answered.downMs ?? "unknown"} failed_first=${answered.failedFirst}`,
      );
    }
    restartWatch = startRestartWatch({
      dataDir,
      logsDir: resolve(config.paths.logs_dir),
      isIdle: () => !shuttingDown && activeSessions.size === 0 && !daemonBusy(locks),
      notify: wake,
    });
  }

  let watchStopped: Promise<void> | undefined;
  const shutdown = stopInOrder({
    // launchd allows 5 s in all; the workers' own grace is 2 s of it.
    budgetMs: 2_000,
    steps: [
      {
        // First, so that a scheduled turn this stop cuts off is left on record
        // as in flight and is launched again at the next start.
        what: "scheduled jobs",
        stop: () => {
          shuttingDown = true;
          scheduler.stop();
        },
      },
      {
        what: "timers",
        stop: () => {
          restartWatch?.stop();
          clearInterval(externalPoke);
          blockedWatch.stop();
          clearInterval(outcomeSweep);
          clearInterval(poolStatsTimer);
          resourceGovernor.stop();
          telemetry.stop();
          exposure.stop();
          clearInterval(watchAttacks);
          clearTimeout(firstTidy);
          clearInterval(logTidyTimer);
          loopLag.stop();
          creditsMaintenance.stop();
          dataTriggerWatcher?.stop();
          chipIn.stop();
          refreshWatcher.stop();
          clearInterval(sandboxReapInterval);
          clearInterval(instantShareReapInterval);
          if (recoveryTimers) {
            clearInterval(recoveryTimers.reaperInterval);
            clearInterval(recoveryTimers.lineInterval);
            clearInterval(recoveryTimers.outboxDrainInterval);
            clearInterval(recoveryTimers.recoveryInterval);
          }
        },
      },
      {
        // Started here and not waited for until the end: it lets its judge
        // finish, which can take 45 s.
        what: "security watch",
        stop: () => {
          watchStopped = watchRuntime.stop();
        },
      },
      // Integration runtimes own their own teardown (watchers, bridges, stores,
      // speech sidecars), each isolated from the others.
      { what: "integrations", stop: () => stopIntegrationRuntimes(integrationRuntimes) },
      { what: "SMS", stop: () => smsRuntime?.stop() },
      { what: "Grok", stop: () => grokRuntime?.stop() },
      {
        what: "website",
        stop: () => {
          setWebsiteDeliverer(null);
          topics?.close();
          plainWords?.close();
          website?.close();
          signInNotices?.stop();
        },
      },
      { what: "calls", stop: () => callRuntime?.stop() },
      { what: "data triggers", stop: () => dataTriggerStore?.close() },
      { what: "refresh jobs", stop: () => refreshStore.close() },
      { what: "recall", stop: () => recall.close() },
      { what: "bridge control", stop: () => bridgeControl.close() },
      // Leaves Messages.app running: the daemon exiting is not a reason to close
      // the operator's messaging client.
      { what: "Messages bridge", stop: () => stopBridge() },
      {
        what: "observers",
        stop: () => {
          personMaintainer.stop();
          ideationObserver?.stop();
          skillCurator.stop();
          ghostObserver.stop();
        },
      },
      { what: "message watcher", stop: () => stop() },
    ],
    last: [
      // So that the workers' session files are flushed. Each gets 2 s, then SIGTERM.
      { what: "model workers", stop: () => shutdownWorkerPool(), waitMs: 2_200 },
      { what: "security watch", stop: () => watchStopped, waitMs: 100 },
      { what: "job store", stop: () => crons.close() },
      { what: "state store", stop: () => state.close() },
      { what: "chat.db", stop: () => chatDb.close() },
    ],
    exit: () => process.exit(0),
  });
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("[fatal]", err);
  process.exit(1);
});

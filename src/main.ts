import { resolve } from "node:path";
import { takePosts } from "./agents/feed.ts";
import { isResultEvent } from "./agents/messages.ts";
import { AgentStore } from "./agents/store.ts";
import { BgJobStore } from "./background/store.ts";
import { banner, highWaterMark } from "./boot/banner.ts";
import { watchBlocked } from "./boot/blocked-watch.ts";
import { daemonBusy } from "./boot/busy.ts";
import { type CatchUp, runCatchUp } from "./boot/catchup.ts";
import { startDashboardFiles } from "./boot/dashboard-files.ts";
import { checkLoadout, formatLoadoutReport } from "./boot/loadout-check.ts";
import { startLoopLag } from "./boot/loop-lag.ts";
import { startMonitors } from "./boot/monitors.ts";
import { exportEnvironment, prepareProcess } from "./boot/prepare.ts";
import { schedulingPriority, throttledQosWarning } from "./boot/qos.ts";
import { reportRestartAtBoot, startRestartWatch } from "./boot/restart-watch.ts";
import { stopInOrder } from "./boot/shutdown.ts";
import { missingStorage } from "./boot/storage.ts";
import { wireThreadGap } from "./boot/thread-gap.ts";
import {
  retireOldJobNotes,
  startHeartbeats,
  startLogTidy,
  startReapers,
  startReviews,
  sweepArchivesAtBoot,
} from "./boot/upkeep.ts";
import { wireAlerts } from "./boot/wire-alerts.ts";
import { wireGrok } from "./boot/wire-grok.ts";
import { CURSOR_KEY, wireInbound } from "./boot/wire-inbound.ts";
import { wireIntegrations } from "./boot/wire-integrations.ts";
import { wireObservers } from "./boot/wire-observers.ts";
import { wireOutreach } from "./boot/wire-outreach.ts";
import { wireRecall } from "./boot/wire-recall.ts";
import { wireRecovery } from "./boot/wire-recovery.ts";
import { wireRefresh } from "./boot/wire-refresh.ts";
import { wireSettled } from "./boot/wire-settled.ts";
import { wireSms } from "./boot/wire-sms.ts";
import { wireTriggers } from "./boot/wire-triggers.ts";
import { wireWebsite } from "./boot/wire-website.ts";
import { startCallRuntime } from "./calls/runtime.ts";
import type { Deps } from "./channels/deps.ts";
import { wakeThread } from "./channels/history.ts";
import { type BatchHandler, SessionPipeline } from "./channels/pipeline.ts";
import { prepareHeldTurn } from "./channels/prepare.ts";
import { clearAbandonedTurnSends } from "./channels/turn-sends.ts";
import { handleBatch } from "./channels/turn.ts";
import { queryTextAhead } from "./channels/turn/inbound-text.ts";
import { startCliWatch } from "./claude/cli-canary.ts";
import { shutdownWorkerPool } from "./claude/warm-pool.ts";
import { loadConfig } from "./config/config.ts";
import { startCreditsMaintenance } from "./credits/maintenance.ts";
import { CronStore } from "./cron/store.ts";
import { AddressChecker } from "./gating/address-check.ts";
import { guestGateFor } from "./gating/allowlist.ts";
import { type GrokRelay, trackGrokTurns } from "./grok/relay.ts";
import { resolveDmTier } from "./guests/access.ts";
import { GuestStore } from "./guests/store.ts";
import {
  controlSocketPath,
  serveBridgeControl,
  startBridge,
  stopBridge,
} from "./imessage/bridge/index.ts";
import { ChatDb } from "./imessage/db.ts";
import { dmChatGuid, getGroupParticipants } from "./imessage/participants.ts";
import { stopIntegrationRuntimes } from "./integrations/host.ts";
import { backendForModel } from "./model/backend.ts";
import { setGroupMembers } from "./model/prompt-sections.ts";
import { cliModelRoles } from "./model/roles.ts";
import { guardTurnWorkers } from "./model/turn-workers.ts";
import { fireJob } from "./scheduler/fire.ts";
import { replayCutOffFires } from "./scheduler/replay.ts";
import { Scheduler } from "./scheduler/scheduler.ts";
import { AddressBook } from "./sessions/address-book.ts";
import { isBlocked } from "./sessions/blocked.ts";
import { voiceBindingFor } from "./sessions/call-binding.ts";
import { ContactBook } from "./sessions/contacts.ts";
import { EchoCache } from "./sessions/echo-cache.ts";
import { type SessionKey, chatIdFromKey, isDmSession } from "./sessions/key.ts";
import { LearnedNames } from "./sessions/learned-names.ts";
import { SessionLocks, sessionLockTimeoutMs } from "./sessions/locks.ts";
import { chatGuidsForSession } from "./sessions/session-scope.ts";
import { StateStore } from "./sessions/store.ts";
import { makeSkillSuggester } from "./skills/suggest.ts";
import { startTopics } from "./topics/start.ts";
import { PREFLIGHT_OK, REPO_ROOT, markDaemonReady } from "./util/daemon-restart.ts";
import { dataFolderProblem } from "./util/data-migrate.ts";
import { every, surviveStrayRejections } from "./util/every.ts";
import { log } from "./util/log.ts";
import { startWatch } from "./watch/runtime.ts";
import { makeWebsiteOffer } from "./webchat/offer.ts";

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
  prepareProcess(config);
  const loopLag = startLoopLag();
  // Before the control socket is served and before catch-up replays anything:
  // a worker the last daemon left running would deliver the same turn again.
  await guardTurnWorkers(config.paths.data_dir);
  clearAbandonedTurnSends(config.paths.data_dir);

  const agentStore = new AgentStore(config.paths.data_dir);
  const bgJobStore = new BgJobStore(config.paths.data_dir);

  exportEnvironment(config);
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
  const stores = { config, state, chatDb, contacts, crons, agentStore, isLeftAlone };
  const outreach = wireOutreach(stores);
  const echoes = new EchoCache();
  const { maintenanceDeps, personMaintainer, ideationObserver, skillCurator } =
    wireObservers(stores);
  startHeartbeats(config);
  const { alert, onRecallOutage } = wireAlerts(stores);
  // Guest gate context for shouldAccept: the store plus the activation
  // alert ("<label> key activated by <handle>").
  const guestGate = guestGateFor(guests, alert);
  // Per-person generation credits: apply any top-up the dashboard did not,
  // and once a day check that the OpenRouter account can cover every
  // wallet's balance. Inert unless [credits].enabled.
  const creditsMaintenance = startCreditsMaintenance({ config, alert });
  startReviews({ config, chatDb, alert });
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
  const interruptTurn = (sessionKey: SessionKey, reason: string): boolean => {
    const controller = turnControllers.get(sessionKey);
    if (!controller || controller.signal.aborted) return false;
    controller.abort(reason);
    return true;
  };
  // What most of the daemon is made from. Each module names what it takes of it.
  const core = { ...stores, echoes, alert, locks, activeSessions, turnControllers, interruptTurn };

  const settled = wireSettled(core);

  // The security watch (src/watch/): started before any worker can be, so
  // that the first one already reports its tool calls to it.
  const watchRuntime = startWatch({
    config,
    dataDir: resolve(config.paths.data_dir),
    repoRoot: REPO_ROOT,
    alert,
    chatDb,
    contacts,
    interruptTurn,
    chatGuidsOf: (sessionKey) => chatGuidsForSession(sessionKey, chatDb, contacts),
    configPath: resolve("./config.toml"),
    logsDir: resolve(config.paths.logs_dir),
    helperPosts: (sessionKey) => takePosts(agentStore, sessionKey),
    // What this conversation has settled, beside the result that names it.
    annotate: settled.beside,
  });

  const recall = wireRecall({ ...core, onOutage: onRecallOutage });

  const dashboardFiles = startDashboardFiles({ ...core, personMaintainer });
  const monitors = startMonitors({ ...core, recall, watchRuntime, bgJobStore });
  const logTidy = startLogTidy(config);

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
    ghostObserver: outreach.observer,
    personMaintainer,
    ideationObserver,
    autoRecall: recall.autoRecallClosure,
    settledNamed: settled.named,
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

  const { website, signInNotices, ...site } = wireWebsite({
    ...core,
    watchRuntime,
    topics,
    deliver: (key, msg) => inbound.deliverToSession(key, msg),
  });
  if (website) deps.website = website;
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
    // starts now, in the recall process, and so does the model's process.
    // Not on a call: a call's turns do not recall (`wantsAutoRecall`).
    onHeld: (key, held) => {
      if (!voiceBindingFor(key)) recall.prepare(queryTextAhead(held, config.identity.names));
      void prepareHeldTurn(key, held, core);
    },
    locks,
  });
  deps.pipeline = pipeline;

  const grok = wireGrok({ ...core, pipeline });
  grokRelay = grok?.relay ?? null;

  const sms = await wireSms({
    ...core,
    pipeline,
    attach: (providers, firstInboundAfter) => {
      deps.sms = providers;
      maintenanceDeps.sms = providers;
      outreach.attachSms(providers, firstInboundAfter);
    },
  });

  let shuttingDown = false;
  const scheduler = new Scheduler({
    store: crons,
    onFire: (job, context) =>
      fireJob(
        job,
        {
          ...core,
          ghostPrefs: outreach.prefs,
          recentThread: (key, guid, sinceMs) => wakeThread(key, guid, deps, sinceMs),
          smsHistory: deps.sms?.history,
          stopping: () => shuttingDown,
          queuedCount: (key) => pipeline.queuedCount(key),
          website,
        },
        context,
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
  const poke = () => scheduler.poke();
  const wake = (sessionKey: string, systemEvent: string) => {
    crons.create({ sessionKey, systemEvent, schedule: { kind: "once", atMs: Date.now() } });
    poke();
  };

  const integrations = await wireIntegrations({
    ...core,
    pipeline,
    poke,
    setLifecycle: (lifecycle) => {
      deps.mirrorLifecycle = lifecycle;
    },
  });

  const triggers = wireTriggers({ ...core, poke });
  sweepArchivesAtBoot();
  const refresh = wireRefresh({ ...core, poke });
  const reapers = startReapers(config);

  retireOldJobNotes(bgJobStore, crons);

  // The missed-name check for groups. One instance serves both inbound paths
  // (catch-up below, the live watcher after it) so the daily cap is shared.
  const addressChecker = new AddressChecker({ config, chatDb, contacts });

  // Recovery catch-up: if a backlog piled up while the daemon was down, coalesce it per chat
  // into ONE turn each (bounded concurrency) and tell the model it was offline — instead of
  // replaying message-by-message, which fired one reply per missed message (group-chat spam)
  // and swamped the worker pool on recovery. The live watcher starts from the post-catch-up
  // cursor as soon as the backlog is read, NOT when its turns finish: waiting for them kept
  // every chat silent for 87 minutes on 2026-09-24 behind two long turns in one DM. A live
  // message for a chat whose catch-up turn hasn't started joins that turn (routeAccepted).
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
      ...core,
      bgJobStore,
      recentThread: (key, guid, sinceMs) => wakeThread(key, guid, deps, sinceMs),
      onWakeUp: poke,
    });
  };
  if (catchUp) void catchUp.drained.then(startRecovery);
  else startRecovery();

  const inbound = wireInbound({
    ...core,
    guests,
    guestGate,
    pipeline,
    website,
    watchRuntime,
    recall,
    addressChecker,
    catchUp,
  });
  const stopWatcher = inbound.watch(watchCursor);

  // FaceTime calls (src/calls/), off unless [facetime].enabled. A call runs
  // inside the caller's own conversation, so it uses the same inbound path a
  // text takes and the same wake-up path cron jobs and agents use.
  const callRuntime = await startCallRuntime({
    ...core,
    deliverToSession: inbound.deliverToSession,
    fireSystemEvent: wake,
    expediteWakeUps: (sessionKey) => {
      if (crons.expedite(sessionKey, isResultEvent) > 0) poke();
    },
    alert: (message) => void alert.notify({ category: "facetime", error: message }),
  });

  website?.replayQueued();
  signInNotices?.start();

  // The boot is done: messages are watched and the backlog is queued. Said in
  // a file, because whoever restarted this daemon is waiting to see it, and a
  // restart that was asked for is answered from here (boot/restart-watch.ts).
  {
    const dataDir = resolve(config.paths.data_dir);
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
          outreach.stopSweep();
          dashboardFiles.stop();
          monitors.stop();
          logTidy.stop();
          loopLag.stop();
          creditsMaintenance.stop();
          triggers?.stop();
          inbound.stopChipIn();
          refresh.stop();
          reapers.stop();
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
      { what: "integrations", stop: () => stopIntegrationRuntimes(integrations) },
      { what: "SMS", stop: () => sms?.stop() },
      { what: "Grok", stop: () => grok?.stop() },
      { what: "website", stop: () => site.stop() },
      { what: "calls", stop: () => callRuntime?.stop() },
      { what: "data triggers", stop: () => triggers?.close() },
      { what: "refresh jobs", stop: () => refresh.close() },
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
          outreach.observer.stop();
        },
      },
      { what: "message watcher", stop: () => stopWatcher() },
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

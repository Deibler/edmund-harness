import { type DispatchResult, dispatchHandoff } from "../agents/handoff.ts";
import {
  MERGED_HEAD,
  NEWS_HEAD,
  TOOL_JOB_HEAD,
  mergeCompletionEvents,
} from "../agents/messages.ts";
import {
  type OperatorAlert,
  isAuthFailure,
  isOperatorActionable,
  isRetryable,
  isUsageLimit,
} from "../alerts/operator-alert.ts";
import { watchPlanAllowance } from "../alerts/plan-allowance.ts";
import { compactionWanted, startIfWanted, turnBegan } from "../channels/compaction.ts";
import { deliverReply } from "../channels/deliver.ts";
import { newsOfTasks } from "../channels/turn/notes.ts";
import { injectIntoRunningTurnAndConfirm } from "../claude/warm-pool.ts";
import { readCodexMeter } from "../codex/meter.ts";
import type { Config } from "../config/config.ts";
import { freshFireBlock } from "../cron/fresh-notes.ts";
import {
  deliverySettles,
  inboundRetryAlreadyAnswered,
  isInboundRetryEvent,
  settleBurst,
  withoutRetryMark,
} from "../cron/retry-marker.ts";
import { type CronStore, fireIdOf } from "../cron/store.ts";
import type { CronJob } from "../cron/types.ts";
import { type RecentThread, wakeThreadBlock } from "../cron/wake-thread.ts";
import { fireBrownNose } from "../ghost/fire.ts";
import type { GhostPrefsStore } from "../ghost/prefs.ts";
import { isBrownNoseEvent } from "../ghost/queue.ts";
import { IDEATION_READY_HEAD, pageStillToGive } from "../ideation/settle.ts";
import type { ChatDb } from "../imessage/db.ts";
import { isPermanentSendError } from "../imessage/send.ts";
import type { HistoryLine } from "../imessage/types.ts";
import { planModelName } from "../model/roles.ts";
import { compactConfigFor, reanchorCodexIfNeeded, runModel } from "../model/runner.ts";
import { ensureSandbox } from "../persona/sandbox.ts";
import { parseInboundDepth } from "../relay/relay.ts";
import { isBlocked } from "../sessions/blocked.ts";
import { voiceBindingFor } from "../sessions/call-binding.ts";
import type { EchoCache } from "../sessions/echo-cache.ts";
import { chatIdFromKey, conversationKey, isGroupSession, isSmsSession } from "../sessions/key.ts";
import type { SessionLocks } from "../sessions/locks.ts";
import type { StateStore } from "../sessions/store.ts";
import { skillIndexFor } from "../skills/index-text.ts";
import { recordSpend, resumedRunSpend } from "../spend/ledger.ts";
import { aside, labelled, withoutReminderTags } from "../util/aside.ts";
import { envelopeStamp } from "../util/clock.ts";
import { beginTurn, endTurn, withLogContext } from "../util/log-context.ts";
import { humanMs, log, snippet } from "../util/log.ts";
import type { WebChannel } from "../webchat/channel.ts";
import { fireReceptions, receptionBlock } from "./reception.ts";

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 5 * 60 * 1000;
/** An expired login lasts until a human logs in again: 63 minutes on
 *  2026-10-23, about 15 hours on 08-25. Three retries five minutes apart gave
 *  up after a quarter of an hour, and 33 scheduled jobs were lost that way.
 *  Doubling from five minutes to a two-hour ceiling covers about 8.5 hours. */
const AUTH_MAX_RETRIES = 8;
const AUTH_RETRY_CEILING_MS = 2 * 60 * 60 * 1000;

/**
 * What a wake-up carries when its turn had begun and a restart cut it off.
 * The turn is in the conversation's own record up to where it stopped, so
 * the model can see what it had already done. Without this it is handed the
 * same event twice and has no reason not to act on it twice.
 */
/** A fresh job's turn is not in front of the run that takes it over. */
export const FRESH_CUT_OFF_NOTE = [
  "[A run of this job was cut off when the assistant's service restarted. Its work is not in front of you, and nothing it had running survived.",
  "Anything it had already sent stands: look at what the thread shows was sent and do not send any of it again.",
  "Finish what is left. If nothing is left, end the turn with an empty reply.]",
].join(" ");

/** The line a fresh job's run is told under its header (CronJob.context). */
export const FRESH_CONTEXT_NOTE =
  "[This job runs in a session of its own, without the conversation's history: what you know of the chat is what is below. What you send goes to the chat as always, and the conversation is told what you sent.]";

export const CUT_OFF_NOTE = [
  "[You were already part-way through handling this when the assistant's service restarted, and your turn was cut off.",
  "Anything you had already sent or done still stands. Nothing you had running survived.",
  "Look at what you did before the cut-off and at what the thread shows you sent. Do not send or do any of it again.",
  "Finish what is left. If nothing is left, end the turn with an empty reply.]",
].join(" ");

/** How many retries a failure gets and how long to wait before this one. */
export function retryPlan(attempt: number, error: string): { max: number; delayMs: number } {
  // A spent allowance is the same kind of outage as a lost login: it ends
  // when something outside the harness changes, not in fifteen minutes.
  if (!isAuthFailure(error) && !isUsageLimit(error)) {
    return { max: MAX_RETRIES, delayMs: RETRY_DELAY_MS };
  }
  return {
    max: AUTH_MAX_RETRIES,
    delayMs: Math.min(RETRY_DELAY_MS * 2 ** Math.max(0, attempt - 1), AUTH_RETRY_CEILING_MS),
  };
}

/**
 * Fire a cron job: resume the session, tell the model the event happened,
 * capture its reply, deliver via iMessage (chunked + sanitized same as a
 * normal inbound reply).
 *
 * Session lock: cron fires share `SessionLocks` with inbound handling so
 * scheduled events can't race a concurrent provider-thread resume.
 *
 * Retry: if the run fails with a retryable error (auth/quota/binary
 * missing, timeouts, transient network/process errors), we queue a
 * one-shot retry in 5 minutes up to 3 attempts total. Operator-actionable
 * subsets (auth/quota/binary) also fire an iMessage alert. The original
 * recurring job still advances as normal — this way a daily cron that
 * missed due to auth expiry or a timeout will catch up shortly after the
 * condition clears, instead of going silent until tomorrow.
 */
export async function fireJob(
  job: CronJob,
  config: Config,
  state: StateStore,
  echoes: EchoCache,
  alert: OperatorAlert,
  locks: SessionLocks,
  crons: CronStore,
  ghostPrefs: GhostPrefsStore,
  recentThread: RecentThread,
  opts: {
    /** Show a finished result to the session's running turn; true once it joined. */
    showToRunningTurn?: (sessionKey: string, text: string) => Promise<boolean>;
    /** chat.db, so a recurring job can see how its last sends landed. */
    chatDb?: ChatDb;
    smsHistory?: SmsHistory;
    /** This fire's turn had begun before a restart cut it off (scheduler/replay.ts). */
    cutOff?: boolean;
    /** The conversation's other fires still behind this one that `accept`
     *  wants: this turn handles them too (scheduler.ts). */
    takeWaiting?: (accept: (job: CronJob) => boolean) => CronJob[];
    /** True once the daemon has begun to stop. */
    stopping?: () => boolean;
    /** Messages waiting for a turn of a conversation: a compaction gives way to them. */
    queuedCount?: (sessionKey: string) => number;
    /** The website, when it is on: shown the turn, and given its reply when
     *  that is where the person is. */
    website?: WebChannel | null;
    /** The model run. A test's stand-in; the real one otherwise. */
    run?: typeof runModel;
    /** Starts a job's agent (CronJob.agent). A test's stand-in; the real one otherwise. */
    dispatchAgent?: (args: Parameters<typeof dispatchHandoff>[0]) => Promise<DispatchResult>;
  } = {},
): Promise<void> {
  // Blocked since this fire was handed on: back on the schedule, which holds it.
  if (isBlocked(job.sessionKey)) {
    const kept = crons.deferMidFire(job.id, job.nextFireMs);
    log.info("blocked", "job held", { job: job.id, session: job.sessionKey, kept });
    return;
  }

  const showToRunningTurn = opts.showToRunningTurn ?? injectIntoRunningTurnAndConfirm;
  // A finished result for a chat whose turn is still running joins that turn
  // at its next tool step instead of waiting for the lock: sub-agent results
  // waited a p90 of 49 minutes and background-job results 28 behind turns
  // that were already running in the same chat (30 days to 2026-10-25). If it
  // cannot join (no turn, no tool step, the turn ended first), it fires as
  // its own turn exactly as before.
  if (isResultWakeUp(job.systemEvent)) {
    const joined = await showToRunningTurn(job.sessionKey, resultNote(job.systemEvent)).catch(
      () => false,
    );
    if (joined) {
      log.info("cron", "result joined the running turn", {
        job: job.id,
        session: job.sessionKey,
        kind: classifyEvent(job.systemEvent),
      });
      return;
    }
  }

  // Brown-nose route: cron rows enqueued by the ghost have a tagged
  // systemEvent. They use a different envelope shape (no "scheduled
  // event" framing), recheck budgets, and respect the global
  // concurrency semaphore.
  if (isBrownNoseEvent(job.systemEvent)) {
    await locks.withLock(job.sessionKey, async () => {
      turnBegan(job.sessionKey);
      await fireBrownNose(
        job,
        config,
        state,
        echoes,
        crons,
        ghostPrefs,
        () => locks.touch(job.sessionKey),
        recentThread,
        { locks, queuedCount: opts.queuedCount },
      );
    });
    return;
  }

  const skip = (why: string | null): boolean => {
    if (why) log.info("cron", `skip ${why}`, { job: job.id, session: job.sessionKey });
    return why !== null;
  };
  if (skip(pageSpent(job, config, opts.chatDb))) return;

  const session = state.getSession(job.sessionKey);
  if (!session) {
    console.warn(`[cron] ${job.id}: no session record for ${job.sessionKey}, skipping`);
    return;
  }

  if (skip(retrySpent(job, session))) return;

  // Grace period: if the job is firing significantly after its scheduled
  // time (daemon was down, auth issues, etc.), skip it rather than deliver
  // a stale morning brief at noon. One-shot system events (pokes, retries,
  // agent-news) have gracePeriodMs=null and always fire. So does a grace of
  // 0, which the tool documents as "always fire": rows written before
  // graceFromMinutes (mcp/tools/cron.ts) stored it as 0 ms.
  if (job.gracePeriodMs !== null && job.gracePeriodMs !== undefined && job.gracePeriodMs > 0) {
    const latenessMs = Date.now() - job.nextFireMs;
    if (latenessMs > job.gracePeriodMs) {
      const lateMin = Math.round(latenessMs / 60_000);
      const graceMin = Math.round(job.gracePeriodMs / 60_000);
      log.warn("cron", `skip stale job (${lateMin}m late, grace=${graceMin}m)`, {
        job: job.id,
        scheduled: new Date(job.nextFireMs).toISOString(),
      });
      return;
    }
  }

  // A job that names an agent starts it in place of a turn; the agent's
  // finished result is what wakes the conversation. One that cannot start
  // (its engine removed, switched off or busy) comes to the conversation.
  let turnJob = job;
  if (job.agent) {
    const dispatch = opts.dispatchAgent ?? dispatchHandoff;
    const started = await dispatch({
      config,
      sessionKey: job.sessionKey,
      handoff: job.agent,
      task: scheduledAgentTask(job),
      role: "scheduled",
    });
    if (started.ok) {
      log.info("cron", "started the job's agent", {
        job: job.id,
        session: job.sessionKey,
        agent: started.agent.id,
        engine: job.agent.engine,
      });
      return;
    }
    log.warn("cron", "the job's agent could not start; firing it as a turn", {
      job: job.id,
      engine: job.agent.engine,
      why: started.why,
    });
    turnJob = {
      ...job,
      agent: null,
      systemEvent: `${job.systemEvent}\n\n${agentNotStartedNote(job.agent.engine, started.why)}`,
    };
  }

  const answers = answersThePerson(job.systemEvent);
  // The fallback changes only the event, so the lock is the job's own.
  await locks.withLock(job.sessionKey, async () => {
    // Asked again: the turn it waited behind may have been the answer.
    const now = state.getSession(turnJob.sessionKey) ?? session;
    if (skip(pageSpent(turnJob, config, opts.chatDb) ?? retrySpent(turnJob, now))) return;
    const { job, fires } = withWaitingResults(turnJob, opts.cutOff ? undefined : opts.takeWaiting);
    // A job in a session of its own leaves the conversation as quiet as it was.
    if (job.context !== "fresh") turnBegan(job.sessionKey);
    // A fire is a turn of its conversation; its records are found under the job's id.
    beginTurn(job.sessionKey, job.id);
    const firedMs = Date.now();
    const onWebsite = opts.website?.wakeUp(job.sessionKey, answers);
    try {
      await withLogContext({ session: job.sessionKey, turn: job.id }, () =>
        runAndDeliver(
          job,
          config,
          state,
          echoes,
          alert,
          crons,
          session.chatGuid,
          () => locks.touch(job.sessionKey),
          recentThread,
          { ...opts, fires, locks, repliesOnWebsite: onWebsite?.here, whereItIs: onWebsite?.note },
        ),
      );
    } finally {
      onWebsite?.end();
      endTurn(job.sessionKey, job.id);
      if (job.context === "fresh")
        noteFreshFire(job, crons, session.chatGuid, firedMs, opts.chatDb, opts.smsHistory);
    }
  });
}

/**
 * A page Edmund made someone is scheduled as a fallback; when he already
 * gave it in conversation (or it was taken down), the fallback is spent.
 */
function pageSpent(job: CronJob, config: Config, chatDb: ChatDb | undefined): string | null {
  const event = withoutRetryMark(job.systemEvent);
  return event.startsWith(IDEATION_READY_HEAD) &&
    !pageStillToGive(config, job.sessionKey, event, chatDb)
    ? "page message: already given or taken down"
    : null;
}

/**
 * Inbound-retry staleness guard. Successful turns cancel these rows
 * (cancelInboundRetries), but one can still fire if it was queued before
 * a daemon restart or raced the cancel. If the session no longer owes a
 * reply, the burst this retry was queued for has been answered — firing
 * would re-invoke the model on a resolved failure and produce a second,
 * out-of-context reply. Requires the outbound to postdate the retry's
 * creation: a mid-turn tool send from BEFORE the failure doesn't count
 * as the answer (see inboundRetryAlreadyAnswered).
 */
function retrySpent(
  job: CronJob,
  session: { lastInboundMs: number; lastOutboundMs: number },
): string | null {
  return inboundRetryAlreadyAnswered(job, session)
    ? "stale inbound retry (answered after failure)"
    : null;
}

/**
 * A finished result's turn, with the other results that came in while it
 * waited for the conversation. Ones that land together are one wake-up before
 * it fires (agents/messages.ts); behind a long turn each had already fired and
 * ran as a turn of its own: 48 of them on 2026-12-27, behind one turn of 87
 * minutes, every one reading the whole conversation again.
 */
export function withWaitingResults(
  job: CronJob,
  takeWaiting: ((accept: (job: CronJob) => boolean) => CronJob[]) | undefined,
): { job: CronJob; fires: string[] } {
  const isResult = (j: CronJob) =>
    isResultWakeUp(j.systemEvent) &&
    j.context !== "fresh" &&
    !j.attachImages?.length &&
    j.harnessWritten === job.harnessWritten;
  const more = takeWaiting && isResult(job) ? takeWaiting(isResult) : [];
  if (more.length === 0) return { job, fires: [fireIdOf(job)] };
  log.info("cron", "took in results that were waiting", {
    job: job.id,
    session: job.sessionKey,
    results: more.length,
  });
  return {
    job: {
      ...job,
      systemEvent: more.reduce((e, j) => mergeCompletionEvents(e, j.systemEvent), job.systemEvent),
    },
    fires: [job, ...more].map(fireIdOf),
  };
}

/** What a scheduled agent is told besides the job's own words. */
export function scheduledAgentTask(job: CronJob): string {
  const when =
    job.schedule.kind === "cron"
      ? `This runs on a schedule (${job.schedule.expr}${job.schedule.tz ? `, ${job.schedule.tz}` : ""}); this is one run of it, and earlier runs' files may be in your working directory.`
      : "It was scheduled to run now.";
  return `${job.systemEvent}\n\n(${when} Job ${job.id}.)`;
}

/** What the conversation is told when a job's agent could not start. */
export function agentNotStartedNote(engine: string, why: string): string {
  return `(This was set to run as a ${engine} agent, which could not start: ${why}. Do it yourself now, or tell the person it could not run.)`;
}

type SmsHistory = (conversation: string, limit: number) => HistoryLine[];

/** What a fresh fire actually sent, read back from the relevant transport. */
function noteFreshFire(
  job: CronJob,
  crons: CronStore,
  chatGuid: string,
  startedMs: number,
  chatDb: ChatDb | undefined,
  smsHistory?: SmsHistory,
): void {
  const endedMs = Date.now();
  let sends: string[] = [];
  try {
    if (isSmsSession(job.sessionKey)) {
      sends = (smsHistory?.(chatIdFromKey(job.sessionKey), 100) ?? [])
        .filter(
          (line) => line.fromMe && line.timestampMs >= startedMs && line.timestampMs <= endedMs,
        )
        .map((line) => line.text.trim())
        .filter(Boolean);
    } else if (chatDb) {
      sends = fireReceptions(chatDb, chatGuid, [{ startedMs, endedMs }], endedMs)[0]?.sends ?? [];
    }
    const kept = crons.noteFreshFire(job.sessionKey, {
      jobId: job.id,
      event: job.systemEvent,
      startedMs,
      endedMs,
      sends,
    });
    log.info(
      "cron",
      kept ? "fresh fire kept for the conversation" : "fresh fire sent nothing to tell",
      { job: job.id, session: job.sessionKey, sends: sends.length },
    );
  } catch (err) {
    log.warn("cron", "could not keep a fresh fire's sends", {
      job: job.id,
      err: (err as Error).message,
    });
  }
}

/**
 * What a wake-up says to the model. In a conversation on a call it carries
 * the same "you are on a call, your reply is spoken" block every other turn
 * of that conversation gets (calls/envelope.ts). Wake-ups were the one path
 * without it, and they include the first turn of every call Edmund places:
 * with nothing but the event to go on, he answered "it is ringing, write
 * your opening line" by narrating what he was doing, and that is what the
 * person heard when they picked up (2026-11-12).
 */
export function wakeEnvelope(
  job: Pick<CronJob, "sessionKey" | "systemEvent">,
  header: string,
  reception: string | null,
  thread: string | null,
  /** CUT_OFF_NOTE, for a wake-up being handled a second time. */
  cutOffNote: string | null = null,
  /** FRESH_CONTEXT_NOTE, for a job in a session of its own. */
  freshNote: string | null = null,
): string {
  const call = voiceBindingFor(job.sessionKey)?.envelopeBlock() ?? null;
  // Somebody else's words, passed along. They are not the harness's to say, so
  // they stand outside, between what goes before and what comes after.
  if (parseInboundDepth(job.systemEvent) > 0)
    return [
      aside(freshNote),
      header,
      withoutReminderTags(job.systemEvent),
      aside([cutOffNote, call, reception, thread].filter(Boolean).join("\n\n")),
    ]
      .filter(Boolean)
      .join("\n\n");
  // The header says a job fired and when. What it asks and what came with it
  // is ours, and goes when the conversation is compacted (util/aside.ts).
  return labelled(
    header,
    [freshNote, job.systemEvent, cutOffNote, call, reception, thread].filter(Boolean).join("\n\n"),
  );
}

async function runAndDeliver(
  job: CronJob,
  config: Config,
  state: StateStore,
  echoes: EchoCache,
  alert: OperatorAlert,
  crons: CronStore,
  chatGuid: string,
  onHeartbeat: (() => void) | undefined,
  recentThread: RecentThread,
  opts: {
    chatDb?: ChatDb;
    cutOff?: boolean;
    stopping?: () => boolean;
    website?: WebChannel | null;
    repliesOnWebsite?: boolean;
    /** For a turn in one of the person's tasks: which, and whether they are there. */
    whereItIs?: string | null;
    run?: typeof runModel;
    locks?: SessionLocks;
    queuedCount?: (sessionKey: string) => number;
    /** Every fire this turn handles, for the store's record of them. */
    fires?: string[];
  } = {},
): Promise<void> {
  const { chatDb } = opts;
  const fires = opts.fires ?? [fireIdOf(job)];
  const now = Date.now();
  const latenessMs = now - job.nextFireMs;
  const latenessNote = latenessMs > 90_000 ? ` · ${Math.round(latenessMs / 60_000)}m late` : "";
  const fresh = job.context === "fresh";
  const thread = wakeThreadBlock(
    job.sessionKey,
    chatGuid,
    config,
    state,
    recentThread,
    true,
    fresh,
  );
  const kind = classifyEvent(job.systemEvent);
  // A recurring job sees how its last sends landed (scheduler/reception.ts).
  const recurring = job.schedule.kind !== "once" && kind === "scheduled";
  let reception: string | null = null;
  if (recurring && chatDb) {
    try {
      reception = receptionBlock(
        fireReceptions(chatDb, chatGuid, crons.recentFireWindows(job.id, 6), now),
      );
    } catch (err) {
      log.warn("cron", "reception lookup failed", { job: job.id, err: (err as Error).message });
    }
  }
  const header = scheduledEventHeader(job.nextFireMs, now, latenessNote);
  const wake = wakeEnvelope(
    job,
    header,
    reception,
    thread,
    opts.cutOff ? (fresh ? FRESH_CUT_OFF_NOTE : CUT_OFF_NOTE) : null,
    fresh ? FRESH_CONTEXT_NOTE : null,
  );
  // A fire in the conversation's own session is one of its turns: it is
  // told what its fresh jobs sent since the last one (cron/fresh-notes.ts).
  const told = fresh
    ? []
    : [
        freshFireBlock(crons, job.sessionKey),
        newsOfTasks({ website: opts.website ?? undefined }, job.sessionKey, false),
        opts.whereItIs,
      ];
  const envelope = [aside(...told), wake].filter(Boolean).join("\n\n");

  log.info("cron", `fire ${kind}`, {
    job: job.id,
    session: job.sessionKey,
    schedule: job.schedule.kind,
    event: snippet(job.systemEvent, 140),
  });
  const started = Date.now();

  const sandboxPath = ensureSandbox(job.sessionKey, null);
  // From here the model has the event. A restart that cuts the turn off
  // hands it over again with CUT_OFF_NOTE (scheduler/replay.ts).
  for (const id of fires) crons.fireBegan(id);
  const result = await (opts.run ?? runModel)(
    {
      sessionKey: job.sessionKey,
      envelope,
      senderLabel: "scheduler",
      senderHandle: null,
      sandboxPath,
      skillIndex: skillIndexFor({
        config,
        dataDir: config.paths.data_dir,
        sessionKey: job.sessionKey,
      }),
      // Wake-ups that carry generated images embed them as
      // content blocks so the model can SEE the result on this turn
      // instead of having to Read the path first.
      images: job.attachImages && job.attachImages.length > 0 ? job.attachImages : undefined,
      // If this cron event is itself a relay envelope (set by
      // relay/relay.ts), carry the depth forward so the receiving
      // session-bot can't relay back beyond MAX_RELAY_DEPTH.
      inboundDepth: parseInboundDepth(job.systemEvent),
      cronJob: job.id,
      onHeartbeat,
      onActivity: (phase, detail) => opts.website?.activity(job.sessionKey, phase, detail),
      onTextDelta: (text) => opts.website?.text(job.sessionKey, text),
      ...(fresh ? { ownSession: true } : {}),
    },
    config,
    state,
  );
  recordSpend(config.paths.data_dir, {
    sessionKey: conversationKey(job.sessionKey),
    subsystem: fresh ? "cron-fresh" : "cron",
    ...resumedRunSpend(result),
    durMs: Date.now() - started,
    contextTokens: result.ok ? (result.contextTokens ?? null) : null,
  });
  void watchPlanAllowance({
    dataDir: config.paths.data_dir,
    marks: config.codex?.allowance_alert_percent,
    model: planModelName(config),
    alert,
    readMeter: readCodexMeter,
  });
  if (recurring && result.ok) {
    try {
      crons.recordFireWindow(job.id, job.sessionKey, started, Date.now());
    } catch {}
  }
  if (!result.ok && opts.stopping?.()) {
    // The daemon stopping ended the turn. That is not the job failing: no
    // alert and no retry in five minutes. The fire is still on record as in
    // flight, and the next start launches it again.
    log.info("cron", `fire cut off by the daemon stopping ${kind}`, {
      job: job.id,
      session: job.sessionKey,
      dur: humanMs(Date.now() - started),
    });
    return;
  }
  if (!result.ok) {
    log.error("cron", `fire failed ${kind}`, {
      job: job.id,
      dur: humanMs(Date.now() - started),
      err: snippet(result.error, 200),
    });
    if (isOperatorActionable(result.error)) {
      await alert.notify({
        category: "scheduled cron job failed",
        error: result.error,
        context: { job: job.id, session: job.sessionKey },
      });
    }
    if (isRetryable(result.error)) {
      scheduleRetry(job, crons, result.error);
    }
    return;
  }
  // The turn ran to its end. What is left is delivery and bookkeeping, and a
  // restart from here on must not run the turn a second time.
  for (const id of fires) crons.fireRan(id);
  // A fresh job's session is its own, and is not kept.
  if (!fresh) {
    state.setClaudeSessionId(job.sessionKey, result.claudeSessionId);
    reanchorCodexIfNeeded(result, compactConfigFor("codex", config), state, job.sessionKey);
    const compaction = { config, state, locks: opts.locks, queuedCount: opts.queuedCount };
    startIfWanted(job.sessionKey, compactionWanted(job.sessionKey, result, compaction), compaction);
  }

  // Tool-only handling: if the model handled the event entirely via mid-turn
  // tools (send_message, send_attachment, etc.) its final assistant text is
  // empty. That's not an error — the user already saw the output. Skip
  // deliverReply so we don't log a spurious "empty after sanitize" failure.
  // An inbound retry stands in for the live turn that failed, so it settles
  // the burst the way that turn would have. Other wake-ups answer nothing
  // the person sent and leave the session's books alone.
  const settles = isInboundRetryEvent(job.systemEvent);
  if (!result.reply?.trim()) {
    if (settles) settleBurst(state, crons, job.sessionKey);
    log.info("cron", `fire ok ${kind} (tool-only)`, {
      job: job.id,
      dur: humanMs(Date.now() - started),
    });
    return;
  }

  const isGroup = isGroupSession(job.sessionKey);
  const delivery = await deliverReply(
    {
      to: isGroup ? chatGuid : chatIdFromKey(job.sessionKey),
      isGroup,
      text: result.reply,
      // Pin the exact chat row for DMs too (the turn path has always done
      // this): a bare handle leaves the pick to IMCore's registry, and a
      // poisoned entry routes the send to the note-to-self thread. Both of
      // today's misdelivered sends were cron deliveries missing this pin.
      chatGuid,
      // A wake-up landing while the conversation is on a call (an agent's
      // result, a reminder) is spoken to the person on the call.
      sessionKey: job.sessionKey,
      website: opts.repliesOnWebsite ? job.sessionKey : undefined,
    },
    config,
    echoes,
  );
  if (settles && deliverySettles(delivery)) settleBurst(state, crons, job.sessionKey);

  if (delivery.errors.length > 0) {
    log.error("cron", `fire delivery errors ${kind}`, {
      job: job.id,
      errors: delivery.errors.join("; "),
    });
    // Recoverable failure (bridge wedge, misroute pending a registry heal):
    // stash the reply so the next inbound turn or the sweeper delivers it
    // once the bridge is healthy — the turn path has always done this, but
    // cron replies were simply dropped (two scheduled sends and a job-done
    // notice were lost this way during one bridge outage + heal cooldown).
    // Permanent (content) errors stay drop-and-log: the same text would
    // fail forever. Never clobber an existing stash — an earlier undelivered
    // reply is not superseded by an unrelated cron's reply.
    if (
      delivery.sent === 0 &&
      !delivery.errors.every((e) => isPermanentSendError(e)) &&
      state.getOutbox(job.sessionKey) === null
    ) {
      state.putOutbox({
        sessionKey: job.sessionKey,
        replyText: result.reply,
        chatGuid,
        isGroup: isGroup ? 1 : 0,
        service: "iMessage",
        nowMs: Date.now(),
      });
      state.recordError(job.sessionKey, "send_failed", Date.now());
      log.warn("cron", `stashed undelivered ${kind} reply to outbox`, {
        job: job.id,
        session: job.sessionKey,
        chars: result.reply.length,
      });
    }
  } else if (delivery.silenced) {
    // Model produced a reply that the outbound sanitizer recognized as a
    // silence-intent statement ("Silent, nothing owed", etc.) and dropped.
    // For recovery / poke wake-ups that's the correct outcome — the model
    // checked, decided no reply was needed, no-oped. Not a delivery error.
    log.info("cron", `fire ok ${kind} (silenced)`, {
      job: job.id,
      dur: humanMs(Date.now() - started),
    });
  } else {
    log.info("cron", `fire ok ${kind}`, {
      job: job.id,
      chunks: delivery.sent,
      dur: humanMs(Date.now() - started),
    });
  }
}

/** Wake-ups that carry a finished result: worth showing to a running turn. */
export function isResultWakeUp(systemEvent: string): boolean {
  const kind = classifyEvent(systemEvent);
  return kind === "agent-news" || kind === "bg-job-done";
}

/**
 * Wake-ups that finish something the person asked for. A result or a retried
 * answer goes back where it was asked for; a reminder is for wherever they
 * are, and that is their phone.
 */
function answersThePerson(systemEvent: string): boolean {
  return isResultWakeUp(withoutRetryMark(systemEvent)) || isInboundRetryEvent(systemEvent);
}

/** How a finished result is shown to a turn that is still running. */
export function resultNote(systemEvent: string): string {
  return labelled(
    "[SYSTEM — a background result arrived while you're working]",
    systemEvent,
    "If the person is waiting on this, tell them with send_message before your next tool call, then carry on with your current task. It will not be shown to you again when this turn ends.",
  );
}

export function classifyEvent(systemEvent: string): string {
  if (systemEvent.startsWith("Self-poke:")) return "poke";
  if (systemEvent.startsWith("[Retry")) return "retry";
  if (systemEvent.startsWith(NEWS_HEAD)) return "agent-news";
  if (systemEvent.startsWith(MERGED_HEAD)) return "agent-news";
  if (systemEvent.startsWith(TOOL_JOB_HEAD)) return "bg-job-done";
  if (systemEvent.startsWith("[System recovery check")) return "recovery";
  return "scheduled";
}

export function scheduleRetry(job: CronJob, crons: CronStore, error = ""): void {
  const { attempt, base } = parseRetryMeta(job.systemEvent);
  const next = attempt + 1;
  const plan = retryPlan(next, error);
  if (next > plan.max) {
    log.error("cron", "retries exhausted — giving up", {
      job: job.id,
      max: plan.max,
    });
    return;
  }
  const retryEvent = `[Retry ${next}/${plan.max}] ${base}`;
  try {
    const retryJob = crons.create({
      sessionKey: job.sessionKey,
      systemEvent: retryEvent,
      schedule: { kind: "once", atMs: Date.now() + plan.delayMs },
      // The same text under a retry prefix, so it keeps its author.
      harnessWritten: job.harnessWritten,
      ...(job.context ? { context: job.context } : {}),
    });
    log.info("cron", "retry scheduled", {
      parent: job.id,
      retry_id: retryJob.id,
      attempt: `${next}/${MAX_RETRIES}`,
      at: new Date(retryJob.nextFireMs).toISOString(),
    });
  } catch (err) {
    log.error("cron", "failed to schedule retry", {
      job: job.id,
      err: snippet(String(err), 200),
    });
  }
}

/**
 * Extract the retry-attempt counter if the event is already a retry, so we
 * can cap the chain at MAX_RETRIES. For a fresh (non-retry) event, attempt
 * is 0 and base is the event verbatim.
 */
function parseRetryMeta(systemEvent: string): { attempt: number; base: string } {
  const m = systemEvent.match(/^\[Retry (\d+)\/\d+\]\s+([\s\S]*)$/);
  if (!m || !m[1] || !m[2]) return { attempt: 0, base: systemEvent };
  return { attempt: Number.parseInt(m[1], 10), base: m[2] };
}

/**
 * The first line of a scheduled event's envelope. Times are in the home zone,
 * stamped like every inbound message: they were UTC ISO, so a reminder firing
 * after 8pm Eastern (16% of fires) carried tomorrow's date beside a model that
 * reads every other time in Eastern.
 */
export function scheduledEventHeader(
  scheduledMs: number,
  firedMs: number,
  latenessNote: string,
): string {
  return `[Scheduled event · scheduled=${envelopeStamp(new Date(scheduledMs))} fired=${envelopeStamp(new Date(firedMs))}${latenessNote}]`;
}

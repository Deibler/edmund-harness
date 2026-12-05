import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { Config } from "../../../src/config/config.ts";
import type { CronStore } from "../../../src/cron/store.ts";
import type { CronJob } from "../../../src/cron/types.ts";
import { resolveIntensity } from "../../../src/ghost/intensity.ts";
import {
  FIRE_LANDING_WINDOW_MS,
  contactFires,
  unpromptedMessages,
  withLandingEvidence,
} from "../../../src/ghost/landed.ts";
import {
  type FireRecord,
  type GhostPrefsStore,
  enrollmentDefaults,
  snoozeActive,
} from "../../../src/ghost/prefs.ts";
import {
  BROWN_NOSE_PREFIX,
  type EnqueueResult,
  decodeBrownNoseSystemEvent,
  enqueueBrownNoseFire,
  isBrownNoseEvent,
} from "../../../src/ghost/queue.ts";
import {
  type GhostDecision,
  type GhostSmsHistory,
  NUDGE_MAX_CHARS,
  readRecentDecisions,
  recordDecisionNote,
  runGhostTick,
} from "../../../src/ghost/think.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import { sandboxDir } from "../../../src/persona/sandbox.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import type { SessionKey } from "../../../src/sessions/key.ts";
import { chatIdFromKey, isGroupSession } from "../../../src/sessions/key.ts";
import type { StateStore } from "../../../src/sessions/store.ts";
import {
  type StoredDecision,
  chatStatus,
  countDecisions,
  countFires,
  decisionKind,
  effectiveWeeklyCap,
  emptyWeek,
  fireResult,
  forceChecks,
  toDecisionDto,
  toFireDto,
  toQueuedDto,
  weeklyUsed,
  whenText,
} from "../services/brownnose.ts";
import { sessionChannel, sessionLabel, sessionMembers } from "../services/labels.ts";
import type {
  BnDetail,
  BnFireDto,
  BnGlobals,
  BnHours,
  BnOverview,
  BnQueuedDto,
  BnRowDto,
  BnRunDto,
  BnRunStage,
  BnWeek,
} from "../types.ts";

type Deps = {
  state: StateStore;
  prefs: GhostPrefsStore;
  contacts: ContactBook;
  chatDb: ChatDb;
  config: Config;
  crons: CronStore;
  /** The text-message line's transcript, when the line is on. chat.db holds
   *  nothing for those chats: without this a look at one reads it as empty
   *  (measured 2026-12-05: 0 of a chat's 29 messages were in the prompt of
   *  the look the page had just started). */
  sms?: GhostSmsHistory | null;
  /** The ghost's look at a chat. A test's stand-in; the real one otherwise. */
  runTick?: typeof runGhostTick;
};

/**
 * /api/brownnose — the operator's view of the proactive ghost, and control.
 *
 *   GET  /                    every chat with what is in the ghost's way,
 *                             the last 7 days in numbers, what is queued,
 *                             what went out, and the runs started from here
 *   GET  /:key                one chat: status, what a force would run into,
 *                             queue, fires with what the chat shows of them,
 *                             the decision log, the ghost's workspace
 *   POST /:key/force          body { nudge?, when?: "now" | "ghost" }
 *                             force a brownnose: the ghost prepares it and it
 *                             IS sent (see ForcedAsk in src/ghost/think.ts)
 *   POST /:key/ask            ask the ghost to look now; it may say no
 *   POST /runs/:id/dismiss    take a finished run off the page
 *   POST /:key/queued/:jobId/{cancel,reschedule,send-now}
 *   POST /:key/{enable,disable,reset,hours,snooze/clear}
 *
 * A look runs minutes, so force and ask answer at once with a run and the
 * page reads its progress from the next GET. A run's later stages (queued,
 * being written, sent) are not remembered here: they are read from the cron
 * row and the fire record each time, so a page opened tomorrow, or after
 * this server restarts, says the same thing.
 */
export function brownnoseRoutes(deps: Deps): Hono {
  const app = new Hono();
  const labelDeps = { contacts: deps.contacts, chatDb: deps.chatDb };
  const landing = { chatDb: deps.chatDb, contacts: deps.contacts, sms: deps.sms ?? undefined };
  const runTick = deps.runTick ?? runGhostTick;
  const label = (key: SessionKey) => sessionLabel(key, labelDeps);
  const keyOf = (raw: string) => decodeURIComponent(raw) as SessionKey;

  // ── what the chat shows of a fire ───────────────────────────────────
  // Read from chat.db (or the SMS store) and kept once the fire's window
  // has closed, after which it cannot change.
  const sentCache = new Map<number, NonNullable<BnFireDto["sent"]>>();
  const sentFor = (f: FireRecord, nowMs: number): NonNullable<BnFireDto["sent"]> => {
    const kept = sentCache.get(f.id);
    if (kept) return kept;
    const sent = unpromptedMessages(
      f.sessionKey,
      landing,
      f.firedAtMs,
      f.firedAtMs + FIRE_LANDING_WINDOW_MS,
    );
    if (nowMs - f.firedAtMs > FIRE_LANDING_WINDOW_MS) sentCache.set(f.id, sent);
    return sent;
  };
  /** A fire as the page shows it. Edmund writing first in its window is the
   *  fire's own message, whatever label the send path left on it. */
  const fireDto = (f: FireRecord, nowMs: number): BnFireDto => {
    const sent = sentFor(f, nowMs);
    const seen = sent.length > 0 && !f.delivered ? { ...f, delivered: true } : f;
    return toFireDto(seen, label(f.sessionKey), nowMs, sent);
  };

  // ── decision logs ───────────────────────────────────────────────────
  // One file per chat; the overview reads about a hundred of them, so each
  // is kept for half a minute and dropped when a run ends for its chat.
  const DECISIONS_TTL_MS = 30_000;
  const decisionCache = new Map<string, { atMs: number; rows: StoredDecision[] }>();
  const decisionsFor = (key: SessionKey, nowMs: number): StoredDecision[] => {
    const kept = decisionCache.get(key);
    if (kept && nowMs - kept.atMs < DECISIONS_TTL_MS) return kept.rows;
    const rows = readRecentDecisions(key, 400) as StoredDecision[];
    decisionCache.set(key, { atMs: nowMs, rows });
    return rows;
  };

  const queuedJobs = (key?: SessionKey): CronJob[] =>
    deps.crons
      .listActive(key)
      .filter((j) => isBrownNoseEvent(j.systemEvent))
      .sort((a, b) => a.nextFireMs - b.nextFireMs);

  // ── runs the operator started ───────────────────────────────────────
  type Run = {
    id: string;
    sessionKey: SessionKey;
    mode: "force" | "ask";
    nudge: string | null;
    when: "now" | "ghost";
    startedAtMs: number;
    decidedAtMs: number | null;
    decision: GhostDecision | null;
    enqueue: EnqueueResult | null;
    error: string | null;
    dismissed: boolean;
  };
  const runs: Run[] = []; // newest first
  const RUNS_KEPT = 40;
  const RUNS_SHOWN_FOR_MS = 24 * 3_600_000;
  /** Each look is a model process of its own; two at once is plenty. */
  const MAX_LOOKS_AT_ONCE = 2;
  let runSeq = 0;
  const isThinking = (r: Run) => r.decidedAtMs === null;
  const thinkingOn = (key: SessionKey) => runs.some((r) => r.sessionKey === key && isThinking(r));

  const runDto = (r: Run, nowMs: number): BnRunDto => {
    const base = {
      id: r.id,
      sessionKey: r.sessionKey,
      label: label(r.sessionKey),
      mode: r.mode,
      nudge: r.nudge,
      when: r.when,
      startedAtMs: r.startedAtMs,
      decidedAtMs: r.decidedAtMs,
      decision: r.decision ? toDecisionDto(r.decision as StoredDecision) : null,
      jobId: null as string | null,
      fireAtMs: null as number | null,
      fire: null as BnFireDto | null,
      replaced: 0,
    };
    const at = (
      stage: BnRunStage,
      headline: string,
      detail: string | null = null,
      more: Partial<BnRunDto> = {},
    ): BnRunDto => ({
      ...base,
      stage,
      live: stage === "thinking" || stage === "queued" || stage === "writing",
      headline,
      detail,
      ...more,
    });

    if (isThinking(r)) {
      return at(
        "thinking",
        r.mode === "force"
          ? "The ghost is reading the chat and preparing the message"
          : "The ghost is looking at the chat",
        "It reads the recent conversation and what it knows about them, and can research or draft before it decides. Usually under a minute; up to six.",
      );
    }
    if (r.error) return at("failed", "The look failed", r.error);
    const d = r.decision;
    if (!d) return at("failed", "The look ended without a decision");
    if (!d.act) {
      const kind = decisionKind(d as StoredDecision);
      if (kind === "rule") return at("blocked", "Not started", d.reason);
      if (kind === "error") return at("failed", "The ghost's run failed", d.reason);
      return at(
        "said_no",
        "The ghost decided not to reach out",
        d.snoozeUntilMs
          ? `${d.reason} (It will leave this chat alone until ${new Date(d.snoozeUntilMs).toLocaleString()}, or until they write.)`
          : d.reason,
      );
    }
    if (!r.enqueue?.enqueued) {
      return at(
        "queue_failed",
        "The ghost wanted to reach out, but it could not be queued",
        r.enqueue?.reason ?? null,
      );
    }
    const jobId = r.enqueue.jobId;
    const replaced = r.enqueue.replaced?.length ?? 0;
    const more = { jobId, replaced, fireAtMs: r.enqueue.jitteredFireAtMs };
    const tz = deps.prefs.get(r.sessionKey)?.timezone ?? deps.config.brown_nose.default_timezone;

    const fire = deps.prefs.fireForJob(jobId);
    if (fire) {
      const dto = fireDto(fire, nowMs);
      const withFire = { ...more, fire: dto, fireAtMs: fire.firedAtMs };
      if (dto.result === "sent") return at("sent", "Sent", null, withFire);
      if (dto.result === "writing") {
        return at(
          "writing",
          "The main model is writing it now",
          "It has the brief and the recent thread, does any work the message needs, then sends.",
          withFire,
        );
      }
      if (dto.result === "kept_quiet") {
        return at(
          "kept_quiet",
          "Not sent: the main model stayed quiet",
          r.mode === "force"
            ? "It was told this one had no veto and answered with nothing to send anyway. Nothing reached the chat."
            : "It read the brief against the chat as it is now and chose not to send. Nothing reached the chat.",
          withFire,
        );
      }
      return at(
        "send_failed",
        dto.result === "interrupted" ? "Cut off before it was sent" : "The send failed",
        "The main model's run or the delivery did not finish. Nothing reached the chat; the reason is in the daemon log under brown-nose-fire.",
        withFire,
      );
    }

    const job = deps.crons.get(jobId);
    if (!job || job.status === "canceled") {
      return at("cancelled", "The queued message was cancelled", null, more);
    }
    if (job.status === "active" || job.status === "paused") {
      const late = nowMs - job.nextFireMs;
      return at(
        "queued",
        late > 0
          ? "Brief ready: going out now"
          : `Brief ready: goes out ${whenText(job.nextFireMs, tz)}`,
        late > 120_000
          ? "It was due a few minutes ago and has not started. The daemon sends queued messages: check that it is running."
          : null,
        { ...more, fireAtMs: job.nextFireMs },
      );
    }
    // The job came up and there is no fire record: it was dropped before the
    // main model ran, and the send path wrote down why.
    const since = (job.lastFiredMs ?? r.decidedAtMs ?? r.startedAtMs) - 1000;
    const note = decisionsFor(r.sessionKey, nowMs).find(
      (x) => x.note === "fire-dropped" && x.tickAtMs >= since,
    );
    if (note) return at("not_sent", "Not sent", note.reason ?? null, more);
    if (nowMs - (job.lastFiredMs ?? nowMs) < 180_000) {
      return at("writing", "Going out now", null, more);
    }
    return at(
      "not_sent",
      "Not sent",
      "The queued message came up and no message was recorded for it. The daemon log (brown-nose-fire) has the reason.",
      more,
    );
  };

  const shownRuns = (nowMs: number, key?: SessionKey): BnRunDto[] =>
    runs
      .filter((r) => !r.dismissed && nowMs - r.startedAtMs < RUNS_SHOWN_FOR_MS)
      .filter((r) => !key || r.sessionKey === key)
      .slice(0, 12)
      .map((r) => runDto(r, nowMs));

  /** The facts the status and the force checks are worked out from. */
  const factsFor = (key: SessionKey, nowMs: number, checkChat: boolean) => {
    const prefs = deps.prefs.get(key);
    const raw = prefs ? deps.prefs.recentFires(key, 20) : [];
    return {
      config: deps.config,
      prefs,
      // On a chat's own page the labels are held against the chat, as the
      // ghost's gates do; the overview takes them as stamped (a hundred
      // chats, each a query).
      fires: checkChat ? withLandingEvidence(raw, key, landing, nowMs) : raw,
      lastInboundMs: deps.state.getSession(key)?.lastInboundMs ?? 0,
      queued: queuedJobs(key).map((j) => toQueuedDto(j, label(key))),
      nowMs,
      startsEnabled: enrollmentDefaults(deps.config.brown_nose, key).enabled,
    };
  };

  const execute = async (run: Run): Promise<void> => {
    const key = run.sessionKey;
    try {
      const decision = await runTick(
        {
          sessionKey: key,
          bypassActiveHours: true,
          bypassBudgets: true,
          trigger: "operator",
          ...(run.mode === "force"
            ? { forced: { nudge: run.nudge ?? undefined, asap: run.when === "now" } }
            : {}),
        },
        {
          config: deps.config,
          chatDb: deps.chatDb,
          contacts: deps.contacts,
          prefs: deps.prefs,
          ...(deps.sms ? { sms: deps.sms } : {}),
        },
      );
      run.decision = decision;
      if (!decision.act) {
        if (decision.snoozeUntilMs) deps.prefs.setSnooze(key, decision.snoozeUntilMs);
        return;
      }
      run.enqueue = enqueueBrownNoseFire({
        sessionKey: key,
        decision,
        config: deps.config,
        crons: deps.crons,
        sessionPrefs: deps.prefs.get(key),
        // Spacing counts from the last message that reached them. This used
        // to hand the queue every fire, so a message the main model had
        // vetoed still held the next one back two days.
        prefsStore: { recentFires: (k, limit) => contactFires(deps.prefs, k, landing, limit) },
        noJitter: run.when === "now",
      });
      if (!run.enqueue.enqueued) {
        // As the observer does: the log must not end on an ACT that was
        // never queued, or the next look takes it for a message sent.
        recordDecisionNote(key, {
          act: false,
          reason: `prior ACT was NOT delivered — enqueue failed: ${run.enqueue.reason}. The hook is still live if it hasn't expired.`,
          tickAtMs: Date.now(),
          note: "enqueue-failed",
        });
      }
    } catch (err) {
      run.error = err instanceof Error ? err.message : String(err);
    } finally {
      run.decidedAtMs = Date.now();
      decisionCache.delete(key);
    }
  };

  const startRun = (
    key: SessionKey,
    opts: { mode: "force" | "ask"; nudge: string | null; when: "now" | "ghost" },
  ): { run: Run } | { error: string; status: 409 | 400 } => {
    if (!deps.state.getSession(key)) return { error: "no such chat", status: 400 };
    if (thinkingOn(key)) {
      return { error: "The ghost is already working on this chat.", status: 409 };
    }
    if (runs.filter(isThinking).length >= MAX_LOOKS_AT_ONCE) {
      return {
        error: `The ghost is already working on ${MAX_LOOKS_AT_ONCE} chats. Wait for one to finish.`,
        status: 409,
      };
    }
    // Checked before the chat is set up, so a refused force leaves nothing behind.
    if (opts.mode === "force") {
      const blocked = forceChecks({ ...factsFor(key, Date.now(), true), running: false }).find(
        (c) => c.effect === "blocks",
      );
      if (blocked) return { error: blocked.text, status: 409 };
    }
    // Set up on first touch, so either button works on any chat.
    if (!deps.prefs.get(key)) {
      deps.prefs.upsert(key, { defaultsIfNew: enrollmentDefaults(deps.config.brown_nose, key) });
    }
    const run: Run = {
      id: `run_${Date.now().toString(36)}_${(runSeq++).toString(36)}`,
      sessionKey: key,
      mode: opts.mode,
      nudge: opts.nudge,
      when: opts.when,
      startedAtMs: Date.now(),
      decidedAtMs: null,
      decision: null,
      enqueue: null,
      error: null,
      dismissed: false,
    };
    runs.unshift(run);
    if (runs.length > RUNS_KEPT) runs.length = RUNS_KEPT;
    void execute(run);
    return { run };
  };

  // ── overview ────────────────────────────────────────────────────────
  app.get("/", (c) => {
    const now = Date.now();
    const weekAgo = now - 7 * 86_400_000;
    const sessions = deps.state.listSessions();
    const prefsByKey = new Map(deps.prefs.list().map((p) => [p.sessionKey, p]));
    const params = resolveIntensity(deps.config.brown_nose.intensity);

    const queuedAll = queuedJobs().map((j) => toQueuedDto(j, label(j.sessionKey as SessionKey)));
    const queuedByKey = new Map<string, BnQueuedDto[]>();
    for (const q of queuedAll) {
      queuedByKey.set(q.sessionKey, [...(queuedByKey.get(q.sessionKey) ?? []), q]);
    }

    const week: BnWeek = emptyWeek();
    // A person's two lines share one log (and its unstamped older rows):
    // count each file once.
    const countedLogs = new Set<string>();
    let on = 0;

    const rows: BnRowDto[] = sessions.map((s) => {
      const key = s.sessionKey as SessionKey;
      const pref = prefsByKey.get(key) ?? null;
      const fires = pref ? deps.prefs.recentFires(key, 20) : [];
      const decisions = pref ? decisionsFor(key, now) : [];
      if (pref?.enabled) on++;
      if (pref && !countedLogs.has(sandboxDir(key))) {
        countedLogs.add(sandboxDir(key));
        countDecisions(week, decisions, weekAgo);
      }
      const look = decisions.find((d) => decisionKind(d) !== "note") ?? null;
      const last = fires[0] ?? null;
      return {
        sessionKey: key,
        label: label(key),
        isGroup: isGroupSession(key),
        channel: sessionChannel(key),
        members: sessionMembers(key, labelDeps),
        lastInboundMs: s.lastInboundMs || null,
        enrolled: pref !== null,
        enabled: pref?.enabled ?? false,
        status: chatStatus({
          config: deps.config,
          prefs: pref,
          fires,
          lastInboundMs: s.lastInboundMs ?? 0,
          queued: queuedByKey.get(key) ?? [],
          nowMs: now,
        }),
        weeklyUsed: weeklyUsed(fires, now),
        weeklyCap: pref ? effectiveWeeklyCap(pref, deps.config) : null,
        activeHours: pref?.activeHours ?? [],
        lastFire: last
          ? {
              firedAtMs: last.firedAtMs,
              result: fireResult(last, now),
              outcome: last.outcome,
              reactionGlyph: last.reactionGlyph,
              forced: last.forced === true,
            }
          : null,
        lastLook: look
          ? { tickAtMs: look.tickAtMs, kind: decisionKind(look), reason: look.reason ?? null }
          : null,
        running: thinkingOn(key),
      };
    });

    countFires(week, deps.prefs.recentFiresAll(1000, weekAgo), weekAgo, now);

    const globals: BnGlobals = {
      enabled: deps.config.brown_nose.enabled,
      intensity: deps.config.brown_nose.intensity,
      cooldownHours: params.cooldownHours,
      weeklyCap: params.weeklyCap,
      sweepMin: params.sweepMin,
      sweepMax: params.sweepMax,
      maxTicksPerDay: deps.config.brown_nose.max_ghost_ticks_per_day,
      prescreen: deps.config.brown_nose.prescreen_enabled,
      ghostModel: deps.config.brown_nose.ghost_model,
    };
    const body: BnOverview = {
      globals,
      week,
      counts: { chats: rows.length, enrolled: prefsByKey.size, on },
      runs: shownRuns(now),
      queued: queuedAll,
      recentFires: deps.prefs.recentFiresAll(10).map((f) => fireDto(f, now)),
      sessions: rows,
    };
    return c.json(body);
  });

  // ── one chat ────────────────────────────────────────────────────────
  app.get("/:key", (c) => {
    const key = keyOf(c.req.param("key"));
    const now = Date.now();
    const session = deps.state.getSession(key);
    const facts = factsFor(key, now, true);
    const row = facts.prefs;
    const decisions = (readRecentDecisions(key, 150) as StoredDecision[]).map(toDecisionDto);

    const stats = { looks: 0, acts: 0, ghostNos: 0, screenedOut: 0, ruleHeld: 0, errors: 0 };
    for (const d of decisions) {
      if (d.kind === "note") continue;
      if (d.kind === "rule") {
        stats.ruleHeld++;
        continue;
      }
      stats.looks++;
      if (d.kind === "act") stats.acts++;
      else if (d.kind === "ghost_no") stats.ghostNos++;
      else if (d.kind === "prescreen_no") stats.screenedOut++;
      else stats.errors++;
    }

    const body: BnDetail = {
      sessionKey: key,
      label: label(key),
      isGroup: isGroupSession(key),
      channel: sessionChannel(key),
      handle: chatIdFromKey(key),
      members: sessionMembers(key, labelDeps),
      lastInboundMs: session?.lastInboundMs || null,
      lastOutboundMs: session?.lastOutboundMs || null,
      prefs: row
        ? {
            enabled: row.enabled,
            disabledReason: row.disabledReason,
            disabledAtMs: row.disabledAtMs,
            weeklyCap: row.weeklyCap,
            cooldownMultiplier: row.cooldownMultiplier,
            timezone: row.timezone,
            activeHours: row.activeHours,
            focusSuggestions: row.focusSuggestions.map((f) => ({
              topic: f.topic,
              usageCount: f.usageCount,
              expiresAtMs: f.expiresAtMs,
            })),
            snoozeUntilMs: row.snoozeUntilMs,
            snoozeActive: snoozeActive(row, session?.lastInboundMs ?? 0, now),
            userNote: row.userNote,
          }
        : null,
      status: chatStatus(facts),
      checks: forceChecks({ ...facts, running: thinkingOn(key) }),
      weeklyUsed: weeklyUsed(facts.fires, now),
      weeklyCap: row ? effectiveWeeklyCap(row, deps.config) : null,
      stats,
      runs: shownRuns(now, key),
      queued: facts.queued,
      fires: (row ? deps.prefs.recentFires(key, 30) : []).map((f) => fireDto(f, now)),
      decisions,
      workspace: readWorkspace(key),
    };
    return c.json(body);
  });

  // ── force / ask ─────────────────────────────────────────────────────
  app.post("/:key/force", async (c) => {
    const key = keyOf(c.req.param("key"));
    const body = await c.req.json().catch(() => ({}));
    const nudge =
      typeof body?.nudge === "string" && body.nudge.trim()
        ? body.nudge.trim().slice(0, NUDGE_MAX_CHARS)
        : null;
    const started = startRun(key, {
      mode: "force",
      nudge,
      when: body?.when === "ghost" ? "ghost" : "now",
    });
    if ("error" in started) return c.json({ error: started.error }, started.status);
    return c.json({ run: runDto(started.run, Date.now()) });
  });

  app.post("/:key/ask", (c) => {
    const key = keyOf(c.req.param("key"));
    const started = startRun(key, { mode: "ask", nudge: null, when: "ghost" });
    if ("error" in started) return c.json({ error: started.error }, started.status);
    return c.json({ run: runDto(started.run, Date.now()) });
  });

  app.post("/runs/:id/dismiss", (c) => {
    const run = runs.find((r) => r.id === c.req.param("id"));
    if (!run) return c.json({ error: "no such run" }, 404);
    if (isThinking(run)) return c.json({ error: "still running" }, 409);
    run.dismissed = true;
    return c.json({ ok: true });
  });

  // ── queued-fire management ──────────────────────────────────────────
  // A queued fire is a once-cron carrying a [BROWN_NOSE] payload. The
  // operator can kill it, move its time, or send it now.

  const ownedBrownNoseJob = (key: SessionKey, jobId: string) => {
    const job = deps.crons.get(jobId);
    if (!job || job.sessionKey !== key || !isBrownNoseEvent(job.systemEvent)) return null;
    return job;
  };

  app.post("/:key/queued/:jobId/cancel", (c) => {
    const key = keyOf(c.req.param("key"));
    const job = ownedBrownNoseJob(key, c.req.param("jobId"));
    if (!job) return c.json({ error: "no such queued fire" }, 404);
    return c.json({ ok: deps.crons.cancel(job.id) });
  });

  app.post("/:key/queued/:jobId/reschedule", async (c) => {
    const key = keyOf(c.req.param("key"));
    const job = ownedBrownNoseJob(key, c.req.param("jobId"));
    if (!job) return c.json({ error: "no such queued fire" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const atMs = typeof body?.atMs === "number" ? Math.round(body.atMs) : Number.NaN;
    if (!Number.isFinite(atMs) || atMs < Date.now() - 60_000) {
      return c.json({ error: "atMs must be a future unix-ms timestamp" }, 400);
    }
    // Keep the payload's expiry ahead of the new fire time — otherwise the
    // moved job would drop itself as expired the moment it fires.
    const payload = decodeBrownNoseSystemEvent(job.systemEvent);
    let systemEvent: string | undefined;
    if (payload && payload.expiresAtMs <= atMs) {
      systemEvent = `${BROWN_NOSE_PREFIX}${JSON.stringify({ ...payload, expiresAtMs: atMs + 6 * 3_600_000 })}`;
    }
    const updated = deps.crons.update(job.id, {
      schedule: { kind: "once", atMs },
      ...(systemEvent ? { systemEvent } : {}),
    });
    if (!updated) return c.json({ error: "job is no longer active" }, 409);
    return c.json({ ok: true, nextFireMs: updated.nextFireMs, expiryExtended: !!systemEvent });
  });

  // Send a queued message now. It becomes the operator's own ask: it goes
  // out whatever pacing and the main model's veto would have said, exactly
  // as a forced one does, with the brief the ghost already wrote.
  app.post("/:key/queued/:jobId/send-now", (c) => {
    const key = keyOf(c.req.param("key"));
    const job = ownedBrownNoseJob(key, c.req.param("jobId"));
    if (!job) return c.json({ error: "no such queued fire" }, 404);
    const payload = decodeBrownNoseSystemEvent(job.systemEvent);
    if (!payload) return c.json({ error: "this queued message cannot be read" }, 409);
    const atMs = Date.now();
    const updated = deps.crons.update(job.id, {
      schedule: { kind: "once", atMs },
      systemEvent: `${BROWN_NOSE_PREFIX}${JSON.stringify({
        ...payload,
        forced: true,
        expiresAtMs: Math.max(payload.expiresAtMs, atMs + 12 * 3_600_000),
      })}`,
    });
    if (!updated) return c.json({ error: "job is no longer active" }, 409);
    return c.json({ ok: true, nextFireMs: updated.nextFireMs });
  });

  // ── active hours ────────────────────────────────────────────────────
  app.post("/:key/hours", async (c) => {
    const key = keyOf(c.req.param("key"));
    const body = await c.req.json().catch(() => ({}));
    const hours: BnHours | null = parseActiveHours(body?.activeHours);
    if (hours === null) return c.json({ error: "invalid activeHours" }, 400);
    const update: Record<string, unknown> = { activeHours: hours };
    if (typeof body?.timezone === "string" && body.timezone.length > 0) {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: body.timezone });
        update.timezone = body.timezone;
      } catch {
        return c.json({ error: "invalid timezone" }, 400);
      }
    }
    deps.prefs.upsert(key, {
      ...update,
      defaultsIfNew: enrollmentDefaults(deps.config.brown_nose, key),
    });
    return c.json({ ok: true, activeHours: hours });
  });

  app.post("/:key/enable", (c) => {
    const key = keyOf(c.req.param("key"));
    deps.prefs.upsert(key, {
      enabled: true,
      disabledReason: null,
      disabledAtMs: null,
      defaultsIfNew: enrollmentDefaults(deps.config.brown_nose, key),
    });
    return c.json({ ok: true });
  });

  app.post("/:key/disable", async (c) => {
    const key = keyOf(c.req.param("key"));
    const body = await c.req.json().catch(() => ({}));
    const reason =
      typeof body?.reason === "string" && body.reason.length > 0 ? body.reason : "dashboard";
    deps.prefs.upsert(key, {
      enabled: false,
      disabledReason: reason,
      disabledAtMs: Date.now(),
      defaultsIfNew: enrollmentDefaults(deps.config.brown_nose, key),
    });
    return c.json({ ok: true, reason });
  });

  app.post("/:key/reset", (c) => {
    const key = keyOf(c.req.param("key"));
    deps.prefs.remove(key);
    return c.json({ ok: true });
  });

  app.post("/:key/snooze/clear", (c) => {
    const key = keyOf(c.req.param("key"));
    deps.prefs.setSnooze(key, null);
    return c.json({ ok: true });
  });

  return app;
}

const DOWS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const HHMM = /^\d{1,2}:\d{2}$/;

function parseActiveHours(raw: unknown): Array<{
  dow: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
  start: string;
  end: string;
}> | null {
  if (!Array.isArray(raw)) return null;
  const out: Array<{ dow: never; start: string; end: string }> = [];
  for (const w of raw.slice(0, 14)) {
    if (!w || typeof w !== "object") return null;
    const { dow, start, end } = w as Record<string, unknown>;
    if (typeof dow !== "string" || !DOWS.has(dow)) return null;
    if (typeof start !== "string" || !HHMM.test(start)) return null;
    if (typeof end !== "string" || !HHMM.test(end)) return null;
    out.push({ dow: dow as never, start, end });
  }
  return out;
}

/** Ghost workspace snapshot: running notes + staged drafts/research. */
function readWorkspace(sessionKey: SessionKey): BnDetail["workspace"] {
  const dir = join(sandboxDir(sessionKey), "brownnose");
  let currentNotes: string | null = null;
  const notesPath = join(dir, "current.md");
  if (existsSync(notesPath)) {
    try {
      currentNotes = readFileSync(notesPath, "utf8").slice(0, 8_000) || null;
    } catch {}
  }
  const files: BnDetail["workspace"]["files"] = [];
  for (const sub of ["drafts", "research"]) {
    const subDir = join(dir, sub);
    if (!existsSync(subDir)) continue;
    try {
      for (const name of readdirSync(subDir)) {
        const p = join(subDir, name);
        const st = statSync(p);
        if (!st.isFile()) continue;
        files.push({
          path: p,
          rel: `${sub}/${name}`,
          sizeBytes: st.size,
          modifiedAtMs: st.mtimeMs,
        });
      }
    } catch {}
  }
  files.sort((a, b) => b.modifiedAtMs - a.modifiedAtMs);
  return { currentNotes, files };
}

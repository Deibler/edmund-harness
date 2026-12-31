import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { resolveIntensity } from "../../../src/ghost/intensity.ts";
import { enrollmentDefaults, snoozeActive } from "../../../src/ghost/prefs.ts";
import {
  BROWN_NOSE_PREFIX,
  decodeBrownNoseSystemEvent,
  isBrownNoseEvent,
} from "../../../src/ghost/queue.ts";
import { NUDGE_MAX_CHARS, readRecentDecisions } from "../../../src/ghost/think.ts";
import { sandboxDir } from "../../../src/persona/sandbox.ts";
import { type SessionKey, chatIdFromKey, isGroupSession } from "../../../src/sessions/key.ts";
import { type BrownnoseDeps, brownnoseRuns } from "../services/brownnose-runs.ts";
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
  toQueuedDto,
  weeklyUsed,
} from "../services/brownnose.ts";
import { sessionChannel, sessionMembers } from "../services/labels.ts";
import type {
  BnDetail,
  BnGlobals,
  BnHours,
  BnOverview,
  BnQueuedDto,
  BnRowDto,
  BnWeek,
} from "../types.ts";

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
export function brownnoseRoutes(deps: BrownnoseDeps): Hono {
  const app = new Hono();
  const keyOf = (raw: string) => decodeURIComponent(raw) as SessionKey;
  const {
    labelDeps,
    label,
    fireDto,
    decisionsFor,
    queuedJobs,
    runs,
    isThinking,
    thinkingOn,
    runDto,
    shownRuns,
    factsFor,
    startRun,
  } = brownnoseRuns(deps);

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

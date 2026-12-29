import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openDb } from "../db/open.ts";
import { anyoneBlocked, isBlocked } from "../sessions/blocked.ts";
import { inThreads, threadsOf } from "../sessions/key.ts";
import { type AgentHandoff, AgentHandoffSchema, parseHandoff } from "../util/agent-handoff.ts";
import { genId } from "../util/ids.ts";
import { nextFire } from "./next-fire.ts";
import type { CronJob, FreshFireNote, JobContext, JobInput, JobSchedule } from "./types.ts";

/** Runtime shape check for the `schedule_json` blob — guards against a
 * hand-edited DB or a schema drift feeding garbage into the scheduler. */
const JobScheduleSchema: z.ZodType<JobSchedule> = z.union([
  z.object({ kind: z.literal("once"), atMs: z.number() }),
  z.object({ kind: z.literal("cron"), expr: z.string(), tz: z.string().optional() }),
]);

/**
 * A fire the scheduler has handed on and has not yet seen end.
 *
 * A job is marked fired before its turn runs, so that a daemon that dies
 * mid-turn does not fire it again at every start. That alone lost the fire:
 * the wake-up was neither due nor done, and nothing repeated it (1 of 2,099
 * fires over the 25 days to 2026-11-29). This is the record that lets the
 * next start see it (scheduler/replay.ts).
 */
export type FireInFlight = {
  fireId: string;
  /** The job as it was when it fired: a recurring job's row has moved on since. */
  job: CronJob;
  firedMs: number;
  /** Times it has been launched again after a restart. */
  replays: number;
  /** Its turn had begun: the model had been handed the event. */
  began: boolean;
  /** Its turn ran to its end: only delivery and bookkeeping were left. */
  ran: boolean;
};

/** One firing of one job. A recurring job has one per occurrence. */
export function fireIdOf(job: Pick<CronJob, "id" | "nextFireMs">): string {
  return `${job.id}@${job.nextFireMs}`;
}

const FiredJobSchema = z.object({
  id: z.string(),
  sessionKey: z.string(),
  systemEvent: z.string(),
  schedule: JobScheduleSchema,
  nextFireMs: z.number(),
  createdAt: z.number(),
  lastFiredMs: z.number().nullable(),
  status: z.enum(["active", "done", "canceled", "paused"]),
  gracePeriodMs: z.number().nullable(),
  attachImages: z.array(z.string()).nullable(),
  harnessWritten: z.boolean(),
  context: z.enum(["conversation", "fresh"]).optional(),
  agent: AgentHandoffSchema.nullable().optional(),
});

function parseJobSchedule(raw: string): JobSchedule | null {
  try {
    return JobScheduleSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** The most fresh-fire notes a session keeps for its next turn. */
export const FRESH_NOTES_KEPT = 50;

export class CronStore {
  private db: Database;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = openDb(join(dataDir, "db", "cron.db"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        system_event TEXT NOT NULL,
        schedule_json TEXT NOT NULL,
        next_fire_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_fired_ms INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        grace_period_ms INTEGER,
        attach_images_json TEXT,
        harness_written INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS jobs_fire_idx ON jobs(status, next_fire_ms);
    `);
    // Migration: add grace_period_ms to existing databases that predate this column.
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN grace_period_ms INTEGER");
    } catch {
      // Column already exists — nothing to do.
    }
    // Migration: add attach_images_json for wake-ups that carry images.
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN attach_images_json TEXT");
    } catch {
      // Column already exists.
    }
    // Migration: who wrote the event. Older rows default to "not the harness".
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN harness_written INTEGER NOT NULL DEFAULT 0");
    } catch {
      // Column already exists.
    }
    // Migration: which context a fire runs in (CronJob.context).
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN context TEXT NOT NULL DEFAULT 'conversation'");
    } catch {
      // Column already exists.
    }
    // Migration: an agent the job starts when it fires (CronJob.agent).
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN agent_json TEXT");
    } catch {
      // Column already exists.
    }
    // Fresh fires the conversation has not been told of yet.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fresh_fire_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        job_id TEXT NOT NULL,
        event TEXT NOT NULL,
        started_ms INTEGER NOT NULL,
        ended_ms INTEGER NOT NULL,
        sends_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS fresh_fire_notes_session_idx ON fresh_fire_notes(session_key, id);
    `);
    // Notes of fires that sent nothing were kept for a few hours on
    // 2026-12-05 and are never shown; a job-only session would hold them forever.
    this.db.exec("DELETE FROM fresh_fire_notes WHERE sends_json = '[]'");
    // When each scheduled fire ran, so the next fire can look up in chat.db
    // what it sent and whether anyone answered (see scheduler/reception.ts).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS job_fires (
        job_id TEXT NOT NULL,
        session_key TEXT NOT NULL,
        started_ms INTEGER NOT NULL,
        ended_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS job_fires_job_idx ON job_fires(job_id, started_ms);
    `);
    // Fires handed on and not yet seen to end (FireInFlight).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fires_in_flight (
        fire_id TEXT PRIMARY KEY,
        job_json TEXT NOT NULL,
        fired_ms INTEGER NOT NULL,
        replays INTEGER NOT NULL DEFAULT 0,
        began INTEGER NOT NULL DEFAULT 0,
        ran INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  recordFireWindow(jobId: string, sessionKey: string, startedMs: number, endedMs: number): void {
    this.db
      .query(
        "INSERT INTO job_fires (job_id, session_key, started_ms, ended_ms) VALUES (?, ?, ?, ?)",
      )
      .run(jobId, sessionKey, startedMs, endedMs);
  }

  /** The job's most recent fire windows, oldest first. */
  recentFireWindows(jobId: string, limit: number): Array<{ startedMs: number; endedMs: number }> {
    const rows = this.db
      .query(
        "SELECT started_ms, ended_ms FROM job_fires WHERE job_id = ? ORDER BY started_ms DESC LIMIT ?",
      )
      .all(jobId, limit) as Array<{ started_ms: number; ended_ms: number }>;
    return rows.reverse().map((r) => ({ startedMs: r.started_ms, endedMs: r.ended_ms }));
  }

  /**
   * A fresh fire ended: its conversation is told at its next turn. A fire
   * that sent nothing is not kept (there is nothing to tell), and a session
   * keeps its newest FRESH_NOTES_KEPT: a session with no turns of its own
   * (a job-only one) never takes its notes, and must not grow a row a fire.
   * Returns whether the note was kept.
   */
  noteFreshFire(sessionKey: string, note: FreshFireNote): boolean {
    if (note.sends.length === 0) return false;
    this.db
      .query(
        "INSERT INTO fresh_fire_notes(session_key, job_id, event, started_ms, ended_ms, sends_json) VALUES (?,?,?,?,?,?)",
      )
      .run(
        sessionKey,
        note.jobId,
        note.event,
        note.startedMs,
        note.endedMs,
        JSON.stringify(note.sends),
      );
    this.db
      .query(
        `DELETE FROM fresh_fire_notes WHERE session_key = ? AND id NOT IN (
           SELECT id FROM fresh_fire_notes WHERE session_key = ? ORDER BY id DESC LIMIT ?)`,
      )
      .run(sessionKey, sessionKey, FRESH_NOTES_KEPT);
    return true;
  }

  /**
   * The fresh fires this conversation has not been told of, oldest first, at
   * most `max` (the newest); every one is forgotten here, told or not.
   */
  takeFreshFireNotes(sessionKey: string, max = 8): { notes: FreshFireNote[]; dropped: number } {
    const rows = this.db
      .query(
        "SELECT job_id, event, started_ms, ended_ms, sends_json FROM fresh_fire_notes WHERE session_key = ? ORDER BY id",
      )
      .all(sessionKey) as Array<{
      job_id: string;
      event: string;
      started_ms: number;
      ended_ms: number;
      sends_json: string;
    }>;
    if (rows.length === 0) return { notes: [], dropped: 0 };
    this.db.query("DELETE FROM fresh_fire_notes WHERE session_key = ?").run(sessionKey);
    const kept = rows.slice(-max);
    return {
      notes: kept.map((r) => ({
        jobId: r.job_id,
        event: r.event,
        startedMs: r.started_ms,
        endedMs: r.ended_ms,
        sends: parseSends(r.sends_json),
      })),
      dropped: rows.length - kept.length,
    };
  }

  create(input: JobInput): CronJob {
    const now = Date.now();
    const next = nextFire(input.schedule, now);
    if (!next) throw new Error("schedule would never fire");
    const gracePeriodMs = input.gracePeriodMs ?? null;
    const attachImages =
      input.attachImages && input.attachImages.length > 0 ? input.attachImages : null;
    const job: CronJob = {
      id: genId("job"),
      sessionKey: input.sessionKey,
      systemEvent: input.systemEvent,
      schedule: input.schedule,
      nextFireMs: next,
      createdAt: now,
      lastFiredMs: null,
      status: "active",
      gracePeriodMs,
      attachImages,
      harnessWritten: input.harnessWritten === true,
      context: input.context ?? "conversation",
      agent: input.agent ?? null,
    };
    this.db
      .query(
        "INSERT INTO jobs(id, session_key, system_event, schedule_json, next_fire_ms, created_at, last_fired_ms, status, grace_period_ms, attach_images_json, harness_written, context, agent_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        job.id,
        job.sessionKey,
        job.systemEvent,
        JSON.stringify(job.schedule),
        job.nextFireMs,
        job.createdAt,
        null,
        job.status,
        gracePeriodMs,
        attachImages ? JSON.stringify(attachImages) : null,
        job.harnessWritten ? 1 : 0,
        job.context ?? "conversation",
        job.agent ? JSON.stringify(job.agent) : null,
      );
    return job;
  }

  /** Mark a row as canceled so an unreadable/corrupt job stops being
   * returned by `nextDue`/`listActive`. */
  private quarantine(id: string): void {
    try {
      this.db.query("UPDATE jobs SET status='canceled' WHERE id = ?").run(id);
    } catch (err) {
      console.error(`[cron] failed to quarantine job ${id}:`, err);
    }
  }

  /** Hydrate a row; if it's unreadable, quarantine it in the DB and return null. */
  private hydrate(row: RawRow): CronJob | null {
    const job = rowToJob(row);
    if (!job) this.quarantine(row.id);
    return job;
  }

  get(id: string): CronJob | null {
    const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as RawRow | undefined;
    return row ? this.hydrate(row) : null;
  }

  /** Pause an active job — the scheduler only picks status='active', so a
   *  paused job simply never fires until resumed. Used by the user portal. */
  pause(id: string): boolean {
    const res = this.db
      .query("UPDATE jobs SET status='paused' WHERE id = ? AND status='active'")
      .run(id);
    return res.changes > 0;
  }

  /** Resume a paused job. Next fire is recomputed from the schedule; a
   *  once-job whose moment passed while paused fires shortly after resume
   *  (late beats lost). */
  resume(id: string): boolean {
    const row = this.db.query("SELECT * FROM jobs WHERE id = ? AND status='paused'").get(id) as
      | RawRow
      | undefined;
    if (!row) return false;
    const job = rowToJob(row);
    if (!job) return false;
    const next =
      job.schedule.kind === "once"
        ? Math.max(job.schedule.atMs, Date.now() + 30_000)
        : (nextFire(job.schedule, Date.now()) ?? Date.now() + 60_000);
    const res = this.db
      .query("UPDATE jobs SET status='active', next_fire_ms=? WHERE id = ? AND status='paused'")
      .run(next, id);
    return res.changes > 0;
  }

  /** A session's jobs in active OR paused state — the user-portal view. */
  listForPortal(sessionKey: string): CronJob[] {
    const rows = this.db
      .query(
        "SELECT * FROM jobs WHERE status IN ('active','paused') AND session_key = ? ORDER BY next_fire_ms ASC",
      )
      .all(sessionKey) as RawRow[];
    return rows.map((r) => this.hydrate(r)).filter((j): j is CronJob => j !== null);
  }

  /**
   * Update an active job's schedule and/or event text.
   * Returns the updated job, or null if the job doesn't exist or isn't active.
   */
  update(
    id: string,
    changes: {
      schedule?: JobSchedule;
      systemEvent?: string;
      gracePeriodMs?: number | null;
      context?: JobContext;
      /** null takes the agent off: the job fires as a turn again. */
      agent?: AgentHandoff | null;
    },
  ): CronJob | null {
    const job = this.get(id);
    if (!job || job.status !== "active") return null;
    const newSchedule = changes.schedule ?? job.schedule;
    const newEvent = changes.systemEvent ?? job.systemEvent;
    const newGrace =
      changes.gracePeriodMs !== undefined ? changes.gracePeriodMs : job.gracePeriodMs;
    const newNext = nextFire(newSchedule, Date.now());
    if (!newNext) throw new Error("updated schedule would never fire");
    // Only the updater's code knows who wrote new text, and today every
    // caller is a model tool, so rewritten text is never the harness's.
    const harnessWritten = job.harnessWritten && newEvent === job.systemEvent;
    const newContext = changes.context ?? job.context ?? "conversation";
    const newAgent = changes.agent !== undefined ? changes.agent : (job.agent ?? null);
    this.db
      .query(
        "UPDATE jobs SET system_event=?, schedule_json=?, next_fire_ms=?, grace_period_ms=?, harness_written=?, context=?, agent_json=? WHERE id=? AND status='active'",
      )
      .run(
        newEvent,
        JSON.stringify(newSchedule),
        newNext,
        newGrace,
        harnessWritten ? 1 : 0,
        newContext,
        newAgent ? JSON.stringify(newAgent) : null,
        id,
      );
    return {
      ...job,
      systemEvent: newEvent,
      schedule: newSchedule,
      nextFireMs: newNext,
      gracePeriodMs: newGrace,
      harnessWritten,
      context: newContext,
      agent: newAgent,
    };
  }

  /**
   * Push an active row's nextFireMs to a later moment without changing
   * the systemEvent or schedule. Used by brown-nose fire deferral when
   * the concurrency cap is hit at fire time. Quietly no-ops if the job
   * has already been canceled/completed.
   */
  bumpNextFire(id: string, newFireAtMs: number): void {
    this.db
      .query("UPDATE jobs SET next_fire_ms=? WHERE id=? AND status='active'")
      .run(newFireAtMs, id);
  }

  /**
   * Defer a job that is currently mid-fire to a later moment. The
   * scheduler marks a once-job `done` BEFORE invoking its handler
   * (crash-safety), so by the time a fire handler decides to defer,
   * `bumpNextFire` — which only touches active rows — silently no-ops
   * and the job is lost. This variant revives a `done` row back to
   * `active` alongside the time bump. Canceled rows stay untouchable.
   * Returns true if a row was rescheduled.
   */
  deferMidFire(id: string, newFireAtMs: number): boolean {
    const res = this.db
      .query(
        "UPDATE jobs SET next_fire_ms=?, status='active' WHERE id=? AND status IN ('active','done')",
      )
      .run(newFireAtMs, id);
    return Number(res.changes) > 0;
  }

  listActive(sessionKey?: string): CronJob[] {
    const rows = sessionKey
      ? this.db
          .query(
            "SELECT * FROM jobs WHERE status='active' AND session_key = ? ORDER BY next_fire_ms ASC",
          )
          .all(sessionKey)
      : this.db.query("SELECT * FROM jobs WHERE status='active' ORDER BY next_fire_ms ASC").all();
    const out: CronJob[] = [];
    for (const row of rows as RawRow[]) {
      const job = this.hydrate(row);
      if (job) out.push(job);
    }
    return out;
  }

  /**
   * A session's jobs whose event starts with `prefix`, in every state, newest
   * first. For a caller that must not schedule again what has already run or
   * was cancelled: `listActive` can see neither, and that is how one dated
   * commitment came to be given up to 14 turns (255 deadline jobs for 105
   * commitments, measured 2026-12-15).
   */
  listByEventPrefix(sessionKey: string, prefix: string, limit = 500): CronJob[] {
    const rows = this.db
      .query(
        "SELECT * FROM jobs WHERE session_key = ? AND substr(system_event, 1, ?) = ? ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(sessionKey, prefix.length, prefix, limit) as RawRow[];
    return rows.map((r) => this.hydrate(r)).filter((j): j is CronJob => j !== null);
  }

  /**
   * The next job to fire. A blocked person's are passed over and stay as they
   * are: once unblocked they are due again, as after the daemon was down.
   */
  nextDue(): CronJob | null {
    const held = JSON.stringify(this.blockedSessions());
    // Skip past any corrupt rows (hydrate quarantines them, so this loop
    // is bounded — each iteration either returns or removes one row).
    for (;;) {
      const row = this.db
        .query(
          `SELECT * FROM jobs WHERE status='active'
             AND session_key NOT IN (SELECT value FROM json_each(?))
           ORDER BY next_fire_ms ASC LIMIT 1`,
        )
        .get(held) as RawRow | undefined;
      if (!row) return null;
      const job = this.hydrate(row);
      if (job) return job;
    }
  }

  private blockedSessions(): string[] {
    if (!anyoneBlocked()) return [];
    return this.db
      .query<{ k: string }, []>("SELECT DISTINCT session_key AS k FROM jobs WHERE status='active'")
      .all()
      .map((row) => row.k)
      .filter(isBlocked);
  }

  cancel(id: string): boolean {
    const res = this.db
      .query("UPDATE jobs SET status='canceled' WHERE id = ? AND status='active'")
      .run(id);
    return res.changes > 0;
  }

  /**
   * Hard-delete inactive rows whose `system_event` contains `pattern`.
   * Used by one-shot migrations / janitorial purges of historical
   * deprecated rows (e.g. legacy recovery-check envelopes). Returns
   * the count deleted. Refuses to delete active rows for safety.
   */
  hardDeleteInactiveByEventPattern(pattern: string): number {
    const res = this.db
      .query("DELETE FROM jobs WHERE status != 'active' AND system_event LIKE ?")
      .run(`%${pattern}%`);
    return Number(res.changes);
  }

  /**
   * Cancel any active self-poke jobs for this session. Called right after
   * an agent/team-completion event is scheduled so the poke — which was
   * only a safety net for the work that just finished — doesn't also fire
   * and trigger a redundant "already handled" reply.
   */
  cancelPokes(sessionKey: string): number {
    const res = this.db
      .query(
        "UPDATE jobs SET status='canceled' WHERE status='active' AND session_key = ? AND system_event LIKE 'Self-poke:%'",
      )
      .run(sessionKey);
    return Number(res.changes ?? 0);
  }

  /**
   * Fold an event into this session's still-pending one-shot that `canMerge`
   * accepts, or schedule a new one-shot. The job fires `delayMs` after the
   * latest event and never later than `maxDelayMs` after the first, so a
   * burst becomes one wake-up while a lone event waits `delayMs`. A job due
   * within the next second is left alone: the scheduler may already have
   * read it, and text added now would never be seen. Immediate transaction:
   * the writers are separate agent-runner processes.
   */
  coalesceOnce(input: {
    sessionKey: string;
    systemEvent: string;
    delayMs: number;
    maxDelayMs: number;
    canMerge: (pendingEvent: string) => boolean;
    merge: (pendingEvent: string, next: string) => string;
  }): CronJob {
    const GUARD_MS = 1_000;
    return this.db
      .transaction((): CronJob => {
        const now = Date.now();
        const rows = this.db
          .query(
            "SELECT * FROM jobs WHERE status='active' AND session_key = ? AND next_fire_ms > ? ORDER BY created_at",
          )
          .all(input.sessionKey, now + GUARD_MS) as RawRow[];
        const pending = rows
          .map((r) => this.hydrate(r))
          .find(
            (j) =>
              j !== null &&
              j.schedule.kind === "once" &&
              j.createdAt + input.maxDelayMs > now + GUARD_MS &&
              input.canMerge(j.systemEvent),
          );
        if (!pending) {
          return this.create({
            sessionKey: input.sessionKey,
            systemEvent: input.systemEvent,
            schedule: { kind: "once", atMs: now + input.delayMs },
          });
        }
        const atMs = Math.min(now + input.delayMs, pending.createdAt + input.maxDelayMs);
        const systemEvent = input.merge(pending.systemEvent, input.systemEvent);
        const schedule: JobSchedule = { kind: "once", atMs };
        this.db
          .query(
            "UPDATE jobs SET system_event = ?, next_fire_ms = ?, schedule_json = ? WHERE id = ?",
          )
          .run(systemEvent, atMs, JSON.stringify(schedule), pending.id);
        return { ...pending, systemEvent, schedule, nextFireMs: atMs };
      })
      .immediate();
  }

  /**
   * Bring a session's pending one-shot wake-ups that `matches` forward to now,
   * each event passed through `rewrite`. Returns how many moved. For a
   * conversation that cannot wait out a debounce meant for texting: on a live
   * call, an agent completion sat 27 s (agents/messages.ts
   * COMPLETION_DEBOUNCE_MS, then the turn in flight) while the caller waited.
   * Only rows still in the future move, so each is rewritten once.
   */
  expedite(
    sessionKey: string,
    matches: (event: string) => boolean,
    rewrite: (event: string) => string = (event) => event,
  ): number {
    return this.db
      .transaction((): number => {
        const now = Date.now();
        const rows = this.db
          .query(
            "SELECT * FROM jobs WHERE status='active' AND session_key = ? AND next_fire_ms > ?",
          )
          .all(sessionKey, now) as RawRow[];
        let moved = 0;
        for (const job of rows.map((r) => this.hydrate(r))) {
          if (!job || job.schedule.kind !== "once" || !matches(job.systemEvent)) continue;
          const schedule: JobSchedule = { kind: "once", atMs: now };
          this.db
            .query(
              "UPDATE jobs SET system_event = ?, next_fire_ms = ?, schedule_json = ? WHERE id = ?",
            )
            .run(rewrite(job.systemEvent), now, JSON.stringify(schedule), job.id);
          moved += 1;
        }
        return moved;
      })
      .immediate();
  }

  markFired(job: CronJob, firedAtMs: number): CronJob {
    const next = nextFire(job.schedule, firedAtMs);
    const status: CronJob["status"] = job.schedule.kind === "once" || !next ? "done" : "active";
    this.db
      .query("UPDATE jobs SET last_fired_ms = ?, next_fire_ms = ?, status = ? WHERE id = ?")
      .run(firedAtMs, next, status, job.id);
    return { ...job, lastFiredMs: firedAtMs, nextFireMs: next, status };
  }

  /**
   * Mark a job fired and record the fire as in flight, in one step: a daemon
   * that dies between the two would otherwise leave a job that is neither
   * due nor known to be unfinished.
   */
  claimFire(job: CronJob, firedAtMs: number): CronJob {
    return this.db
      .transaction((): CronJob => {
        const fired = this.markFired(job, firedAtMs);
        this.db
          .query(
            "INSERT OR REPLACE INTO fires_in_flight (fire_id, job_json, fired_ms) VALUES (?, ?, ?)",
          )
          .run(fireIdOf(job), JSON.stringify(job), firedAtMs);
        return fired;
      })
      .immediate();
  }

  /** The fire has ended, however it ended. */
  endFire(fireId: string): void {
    this.db.query("DELETE FROM fires_in_flight WHERE fire_id = ?").run(fireId);
  }

  /** The fire's turn is about to be handed to the model. */
  fireBegan(fireId: string): void {
    this.db.query("UPDATE fires_in_flight SET began = 1 WHERE fire_id = ?").run(fireId);
  }

  /** The fire's turn ran to its end. */
  fireRan(fireId: string): void {
    this.db.query("UPDATE fires_in_flight SET ran = 1 WHERE fire_id = ?").run(fireId);
  }

  /** The fire is being launched again after a restart. */
  countReplay(fireId: string): void {
    this.db.query("UPDATE fires_in_flight SET replays = replays + 1 WHERE fire_id = ?").run(fireId);
  }

  /**
   * Every fire handed on and not seen to end, oldest first. Read before the
   * scheduler starts, each one is a fire the last daemon left unfinished. A
   * row that cannot be read is removed: it can never be launched.
   */
  firesInFlight(): FireInFlight[] {
    const rows = this.db
      .query<
        {
          fire_id: string;
          job_json: string;
          fired_ms: number;
          replays: number;
          began: number;
          ran: number;
        },
        []
      >("SELECT * FROM fires_in_flight ORDER BY fired_ms, fire_id")
      .all();
    const fires: FireInFlight[] = [];
    for (const row of rows) {
      let job: CronJob;
      try {
        job = FiredJobSchema.parse(JSON.parse(row.job_json));
      } catch {
        console.error(`[cron] a fire in flight could not be read and is dropped: ${row.fire_id}`);
        this.endFire(row.fire_id);
        continue;
      }
      fires.push({
        fireId: row.fire_id,
        job,
        firedMs: row.fired_ms,
        replays: row.replays,
        began: row.began === 1,
        ran: row.ran === 1,
      });
    }
    return fires;
  }

  /** Every job of a conversation and its tasks, and what is kept of each firing. Returns how many jobs. */
  erase(sessionKey: string): number {
    const mine = threadsOf(sessionKey);
    return this.db.transaction(() => {
      this.db.query(`DELETE FROM job_fires WHERE ${inThreads("session_key")}`).run(...mine);
      this.db.query(`DELETE FROM fresh_fire_notes WHERE ${inThreads("session_key")}`).run(...mine);
      this.db
        .query(
          `DELETE FROM fires_in_flight WHERE ${inThreads("json_extract(job_json, '$.sessionKey')")}`,
        )
        .run(...mine);
      return this.db.query(`DELETE FROM jobs WHERE ${inThreads("session_key")}`).run(...mine)
        .changes;
    })();
  }

  close(): void {
    this.db.close();
  }
}

function parseSends(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

type RawRow = {
  id: string;
  session_key: string;
  system_event: string;
  schedule_json: string;
  next_fire_ms: number;
  created_at: number;
  last_fired_ms: number | null;
  status: CronJob["status"];
  grace_period_ms: number | null;
  attach_images_json: string | null;
  harness_written: number | null;
  context?: string | null;
  agent_json?: string | null;
};

/** Hydrate a DB row into a CronJob, or `null` if its schedule blob is
 * unreadable (corrupt / hand-edited / schema drift). Callers should
 * quarantine null rows so the scheduler doesn't trip over them again. */
function rowToJob(r: RawRow): CronJob | null {
  const schedule = parseJobSchedule(r.schedule_json);
  if (!schedule) {
    console.error(
      `[cron] job ${r.id} has an unreadable schedule_json — quarantining: ${r.schedule_json}`,
    );
    return null;
  }
  let attachImages: string[] | null = null;
  if (r.attach_images_json) {
    try {
      const parsed = JSON.parse(r.attach_images_json);
      if (Array.isArray(parsed))
        attachImages = parsed.filter((s): s is string => typeof s === "string");
    } catch {
      // Malformed JSON (shouldn't happen — we wrote it) — treat as no attachments.
    }
  }
  return {
    id: r.id,
    sessionKey: r.session_key,
    systemEvent: r.system_event,
    schedule,
    nextFireMs: r.next_fire_ms,
    createdAt: r.created_at,
    lastFiredMs: r.last_fired_ms,
    status: r.status,
    gracePeriodMs: r.grace_period_ms,
    attachImages,
    harnessWritten: r.harness_written === 1,
    context: r.context === "fresh" ? "fresh" : "conversation",
    agent: parseHandoff(r.agent_json),
  };
}

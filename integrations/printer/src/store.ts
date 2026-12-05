import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Need, Plan } from "./filament.ts";

/**
 * Print jobs, the approvals that gate them, the watches that wake Edmund, and
 * an audit trail. One SQLite file in the data dir, opened by the daemon's
 * runtime and by each session's tool process (WAL keeps them out of each
 * other's way).
 */

export type JobStatus =
  | "draft"
  | "awaiting_approval"
  | "approved"
  | "declined"
  | "starting"
  | "printing"
  | "finished"
  | "failed"
  | "cancelled"
  /** Over, but nobody saw how: Edmund was not running when it ended and the printer has moved on. */
  | "ended";

/** A job in one of these is over, however it ended. */
export const OVER: JobStatus[] = ["finished", "failed", "cancelled", "declined", "ended"];

export type Job = {
  id: number;
  token: string;
  title: string;
  requester: string;
  requesterHandle: string;
  originSession: string;
  originChat: string;
  /** The print-ready .gcode.3mf. */
  file: string;
  /** The model it was sliced from, for re-slicing. */
  source: string;
  plate: number;
  plateType: string;
  needs: Need[];
  /** Filament pins the person accepted: project filament index -> tray id. */
  prefer: Record<number, number>;
  estimateS: number;
  weightG: number;
  settings: Record<string, unknown>;
  preview: string;
  status: JobStatus;
  designNote: string;
  remoteName: string;
  createdMs: number;
  updatedMs: number;
  startedMs: number | null;
  endedMs: number | null;
  endNote: string;
  finalPhoto: string;
  timelapse: string;
  /** The entry in the shared work log this print is filed under. Null only for jobs older than the log. */
  workId: number | null;
  /** How far the print had got when it ended short of the end, in percent. Null when it finished or nobody saw. */
  endPercent: number | null;
  /** How it came out, in Edmund's or the person's words, recorded after it was looked at. */
  outcome: string;
  /** How many times this job's print has been started: once by Edmund, then once for each restart at the printer. */
  attempts: number;
};

/**
 * What someone is asked: to start a print, cancel or resume one, (when
 * Edmund's plate check is unsure) to confirm from a photo that the plate is
 * clear, (from a person who approves their own prints) to confirm that the
 * spools the print will use are the right ones and are loaded, or (from an
 * approver) to let a person approve their own prints from then on.
 */
export type ApprovalAction = "start" | "cancel" | "resume" | "plate" | "filament" | "grant";
type ApprovalStatus = "pending" | "approved" | "declined" | "used" | "expired";

export type Approval = {
  id: number;
  jobId: number | null;
  action: ApprovalAction;
  chatGuid: string;
  sessionKey: string;
  askedMs: number;
  askText: string;
  askGuid: string;
  status: ApprovalStatus;
  decidedMs: number | null;
  decidedBy: string;
  decidedText: string;
  /** What the AMS held for this job when the ask went out. */
  trays: string;
  plan: Plan | null;
  /** The print this cancel or resume is about, by name, when there is no job. */
  target: string;
  /** For a plate confirmation: the capture time (frame id) of the photo the approver was shown. */
  frameMs: number | null;
};

/** A filament a piece of work means to use, as filed: material and "#RRGGBB". */
export type WorkFilament = { type: string; color: string };

/**
 * One entry in the shared work log: what a conversation is making, for whom,
 * and in which colors. Filed before any work on the print starts, and read
 * by every conversation, which is how each of them knows what the printer
 * and the AMS are being used for. See worklog.ts.
 */
export type Work = {
  id: number;
  sessionKey: string;
  title: string;
  /** Who it is for, by name. */
  who: string;
  /** What the print is, in a sentence or two, for someone who has not seen the conversation. */
  summary: string;
  /** The colors it means to use, as filed. Once it has sliced jobs, theirs are what counts. */
  filaments: WorkFilament[];
  /** Set when its conversation gave it up. */
  closedMs: number | null;
  closeNote: string;
  createdMs: number;
  touchedMs: number;
};

/** Someone the approver lets approve their own prints, from their own conversation. */
export type SelfApprover = {
  handle: string;
  name: string;
  askedMs: number;
  /** The ask the approver answered, when it was granted in conversation. */
  askId: number | null;
  /** Null until an approver's yes is found. */
  grantedMs: number | null;
  grantedBy: string;
  revokedMs: number | null;
};

export type WatchKind = "progress" | "layer" | "finish" | "state" | "error" | "filament";

export type Watch = {
  id: number;
  sessionKey: string;
  kind: WatchKind;
  threshold: number | null;
  /** Tray id for a filament watch on one slot. */
  slot: number | null;
  note: string;
  jobId: number | null;
  /** The print this watch belongs to; a progress watch never fires on a different print. */
  printKey: string;
  createdMs: number;
  firedMs: number | null;
  repeat: boolean;
  active: boolean;
  /** Set automatically by a print start rather than asked for. */
  auto: boolean;
  /** For filament watches: what was loaded when the watch was set (or last fired). */
  baseline: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  requester TEXT NOT NULL DEFAULT '',
  requester_handle TEXT NOT NULL DEFAULT '',
  origin_session TEXT NOT NULL,
  origin_chat TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  plate INTEGER NOT NULL DEFAULT 1,
  plate_type TEXT NOT NULL DEFAULT '',
  needs TEXT NOT NULL DEFAULT '[]',
  prefer TEXT NOT NULL DEFAULT '{}',
  estimate_s INTEGER NOT NULL DEFAULT 0,
  weight_g REAL NOT NULL DEFAULT 0,
  settings TEXT NOT NULL DEFAULT '{}',
  preview TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  design_note TEXT NOT NULL DEFAULT '',
  remote_name TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  started_ms INTEGER,
  ended_ms INTEGER,
  end_note TEXT NOT NULL DEFAULT '',
  final_photo TEXT NOT NULL DEFAULT '',
  timelapse TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER,
  action TEXT NOT NULL,
  chat_guid TEXT NOT NULL,
  session_key TEXT NOT NULL,
  asked_ms INTEGER NOT NULL,
  ask_text TEXT NOT NULL DEFAULT '',
  ask_guid TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  decided_ms INTEGER,
  decided_by TEXT NOT NULL DEFAULT '',
  decided_text TEXT NOT NULL DEFAULT '',
  trays TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  frame_ms INTEGER
);
CREATE TABLE IF NOT EXISTS watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  threshold REAL,
  slot INTEGER,
  note TEXT NOT NULL DEFAULT '',
  job_id INTEGER,
  print_key TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  fired_ms INTEGER,
  repeat INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  auto INTEGER NOT NULL DEFAULT 0,
  baseline TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ms INTEGER NOT NULL,
  job_id INTEGER,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS work (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT NOT NULL,
  title TEXT NOT NULL,
  who TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  filaments TEXT NOT NULL DEFAULT '[]',
  closed_ms INTEGER,
  close_note TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  touched_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS self_approvers (
  handle TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  asked_ms INTEGER NOT NULL,
  ask_id INTEGER,
  granted_ms INTEGER,
  granted_by TEXT NOT NULL DEFAULT '',
  revoked_ms INTEGER
);
CREATE INDEX IF NOT EXISTS approvals_pending ON approvals(status);
CREATE INDEX IF NOT EXISTS watches_active ON watches(active);
`;

type Row = Record<string, unknown>;

const json = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string" || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};

function toJob(r: Row): Job {
  return {
    id: Number(r.id),
    token: String(r.token),
    title: String(r.title),
    requester: String(r.requester),
    requesterHandle: String(r.requester_handle),
    originSession: String(r.origin_session),
    originChat: String(r.origin_chat),
    file: String(r.file),
    source: String(r.source),
    plate: Number(r.plate),
    plateType: String(r.plate_type),
    needs: json<Need[]>(r.needs, []),
    prefer: json<Record<number, number>>(r.prefer, {}),
    estimateS: Number(r.estimate_s),
    weightG: Number(r.weight_g),
    settings: json<Record<string, unknown>>(r.settings, {}),
    preview: String(r.preview),
    status: String(r.status) as JobStatus,
    designNote: String(r.design_note),
    remoteName: String(r.remote_name),
    createdMs: Number(r.created_ms),
    updatedMs: Number(r.updated_ms),
    startedMs: r.started_ms == null ? null : Number(r.started_ms),
    endedMs: r.ended_ms == null ? null : Number(r.ended_ms),
    endNote: String(r.end_note),
    finalPhoto: String(r.final_photo),
    timelapse: String(r.timelapse),
    workId: r.work_id == null ? null : Number(r.work_id),
    endPercent: r.end_percent == null ? null : Number(r.end_percent),
    outcome: String(r.outcome ?? ""),
    attempts: Number(r.attempts ?? 1),
  };
}

function toWork(r: Row): Work {
  return {
    id: Number(r.id),
    sessionKey: String(r.session_key),
    title: String(r.title),
    who: String(r.who),
    summary: String(r.summary),
    filaments: json<WorkFilament[]>(r.filaments, []),
    closedMs: r.closed_ms == null ? null : Number(r.closed_ms),
    closeNote: String(r.close_note),
    createdMs: Number(r.created_ms),
    touchedMs: Number(r.touched_ms),
  };
}

function toSelfApprover(r: Row): SelfApprover {
  return {
    handle: String(r.handle),
    name: String(r.name),
    askedMs: Number(r.asked_ms),
    askId: r.ask_id == null ? null : Number(r.ask_id),
    grantedMs: r.granted_ms == null ? null : Number(r.granted_ms),
    grantedBy: String(r.granted_by),
    revokedMs: r.revoked_ms == null ? null : Number(r.revoked_ms),
  };
}

function toApproval(r: Row): Approval {
  return {
    id: Number(r.id),
    jobId: r.job_id == null ? null : Number(r.job_id),
    action: String(r.action) as ApprovalAction,
    chatGuid: String(r.chat_guid),
    sessionKey: String(r.session_key),
    askedMs: Number(r.asked_ms),
    askText: String(r.ask_text),
    askGuid: String(r.ask_guid),
    status: String(r.status) as ApprovalStatus,
    decidedMs: r.decided_ms == null ? null : Number(r.decided_ms),
    decidedBy: String(r.decided_by),
    decidedText: String(r.decided_text),
    trays: String(r.trays),
    plan: json<Plan | null>(r.plan, null),
    target: String(r.target),
    frameMs: r.frame_ms == null ? null : Number(r.frame_ms),
  };
}

function toWatch(r: Row): Watch {
  return {
    id: Number(r.id),
    sessionKey: String(r.session_key),
    kind: String(r.kind) as WatchKind,
    threshold: r.threshold == null ? null : Number(r.threshold),
    slot: r.slot == null ? null : Number(r.slot),
    note: String(r.note),
    jobId: r.job_id == null ? null : Number(r.job_id),
    printKey: String(r.print_key),
    createdMs: Number(r.created_ms),
    firedMs: r.fired_ms == null ? null : Number(r.fired_ms),
    repeat: Number(r.repeat) === 1,
    active: Number(r.active) === 1,
    auto: Number(r.auto) === 1,
    baseline: String(r.baseline ?? ""),
  };
}

export function printerDir(dataDir: string): string {
  return join(dataDir, "printer");
}

export class PrinterStore {
  readonly db: Database;

  constructor(dataDir: string) {
    const dir = printerDir(dataDir);
    mkdirSync(dir, { recursive: true });
    this.db = new Database(join(dir, "printer.db"));
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
    // Columns added after a table was first created.
    const cols = (this.db.query("PRAGMA table_info(approvals)").all() as Row[]).map((c) =>
      String(c.name),
    );
    if (!cols.includes("frame_ms"))
      this.db.exec("ALTER TABLE approvals ADD COLUMN frame_ms INTEGER");
    const jobCols = (this.db.query("PRAGMA table_info(jobs)").all() as Row[]).map((c) =>
      String(c.name),
    );
    const added: Array<[string, string]> = [
      ["work_id", "INTEGER"],
      ["end_percent", "INTEGER"],
      ["outcome", "TEXT NOT NULL DEFAULT ''"],
      ["attempts", "INTEGER NOT NULL DEFAULT 1"],
    ];
    for (const [name, type] of added) {
      if (jobCols.includes(name)) continue;
      try {
        this.db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
      } catch {
        // Another process opening the store at the same moment added it first.
      }
    }
    this.fileJobsOlderThanTheLog();
    this.nameStopsForWhatTheyWere();
  }

  /**
   * Until 2026-11-30 a print stopped by a person at the printer was recorded
   * as failed, with no reason: the printer says FAILED at once and names the
   * cause ("The task was canceled", 0300_400C) 3 to 28 seconds later, and
   * the job was settled on the first report. Every one of the eleven
   * "failed" prints on the first deployment was a person stopping it. The
   * cause is on record, in the wake-up the error watch fired, so once, each
   * failed job with that code within a minute and a half of its end is
   * called what it was.
   */
  private nameStopsForWhatTheyWere(): void {
    const version = () =>
      Number((this.db.query("PRAGMA user_version").get() as Row | null)?.user_version ?? 0);
    if (version() >= 2) return;
    this.db
      .transaction(() => {
        if (version() >= 2) return;
        this.db
          .query(
            `UPDATE jobs SET status = 'cancelled',
               end_note = CASE WHEN end_note = '' THEN 'Stopped at the printer by a person.' ELSE end_note END
             WHERE status = 'failed' AND ended_ms IS NOT NULL AND EXISTS (
               SELECT 1 FROM events e WHERE e.kind = 'watch_fired'
                 AND (e.job_id = jobs.id OR e.job_id IS NULL)
                 AND (e.detail LIKE '%0300_400C%' OR e.detail LIKE '%0500_400E%')
                 AND e.ms BETWEEN jobs.ended_ms - 5000 AND jobs.ended_ms + 90000)`,
          )
          .run();
        this.db.exec("PRAGMA user_version = 2");
      })
      .immediate();
  }

  /**
   * The work log is newer than the jobs table. Once, when the log arrives,
   * every job that is still open and was touched in the last day is filed
   * under an entry made from the job itself, so a print already underway is
   * in the log and its next plate is not refused for being unfiled. Older
   * jobs stay unfiled until someone picks them up again.
   */
  private fileJobsOlderThanTheLog(): void {
    const version = () =>
      Number((this.db.query("PRAGMA user_version").get() as Row | null)?.user_version ?? 0);
    if (version() >= 1) return;
    this.db
      .transaction(() => {
        if (version() >= 1) return;
        const rows = this.db
          .query(
            `SELECT * FROM jobs WHERE work_id IS NULL AND updated_ms > ?
               AND status NOT IN (${OVER.map(() => "?").join(",")}) ORDER BY id`,
          )
          .all(Date.now() - 24 * 3600_000, ...OVER) as Row[];
        for (const job of rows.map(toJob)) {
          const w = this.db
            .query(
              `INSERT INTO work (session_key, title, who, filaments, created_ms, touched_ms)
               VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
            )
            .get(
              job.originSession,
              job.title,
              job.requester,
              JSON.stringify(job.needs.map((n) => ({ type: n.type, color: n.color }))),
              job.createdMs,
              job.updatedMs,
            ) as Row;
          this.db.query("UPDATE jobs SET work_id = ? WHERE id = ?").run(Number(w.id), job.id);
        }
        this.db.exec("PRAGMA user_version = 1");
      })
      .immediate();
  }

  close(): void {
    this.db.close();
  }

  log(kind: string, detail: string, jobId: number | null = null): void {
    this.db
      .query("INSERT INTO events (ms, job_id, kind, detail) VALUES (?, ?, ?, ?)")
      .run(Date.now(), jobId, kind, detail.slice(0, 4000));
  }

  events(jobId: number | null, limit = 50): Array<{ ms: number; kind: string; detail: string }> {
    const rows =
      jobId === null
        ? this.db.query("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit)
        : this.db
            .query("SELECT * FROM events WHERE job_id = ? ORDER BY id DESC LIMIT ?")
            .all(jobId, limit);
    return (rows as Row[]).map((r) => ({
      ms: Number(r.ms),
      kind: String(r.kind),
      detail: String(r.detail),
    }));
  }

  /* ── jobs ─────────────────────────────────────────────────────────────── */

  createJob(j: {
    title: string;
    requester: string;
    requesterHandle: string;
    originSession: string;
    originChat: string;
    file: string;
    source: string;
    plate: number;
    plateType: string;
    needs: Need[];
    estimateS: number;
    weightG: number;
    settings: Record<string, unknown>;
    preview: string;
    /** The work log entry it is filed under. */
    workId?: number | null;
  }): Job {
    const now = Date.now();
    const token = randomBytes(16).toString("hex");
    const r = this.db
      .query(
        `INSERT INTO jobs (token, title, requester, requester_handle, origin_session, origin_chat, file, source,
           plate, plate_type, needs, estimate_s, weight_g, settings, preview, work_id, status, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?) RETURNING id`,
      )
      .get(
        token,
        j.title,
        j.requester,
        j.requesterHandle,
        j.originSession,
        j.originChat,
        j.file,
        j.source,
        j.plate,
        j.plateType,
        JSON.stringify(j.needs),
        Math.round(j.estimateS),
        j.weightG,
        JSON.stringify(j.settings),
        j.preview,
        j.workId ?? null,
        now,
        now,
      ) as Row;
    const job = this.job(Number(r.id))!;
    this.log("job_created", `${job.title} for ${job.requester || "unknown"}`, job.id);
    return job;
  }

  job(id: number): Job | null {
    const r = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as Row | null;
    return r ? toJob(r) : null;
  }

  jobByToken(token: string): Job | null {
    const r = this.db.query("SELECT * FROM jobs WHERE token = ?").get(token) as Row | null;
    return r ? toJob(r) : null;
  }

  jobs(opts: { session?: string; limit?: number; open?: boolean } = {}): Job[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (opts.session) {
      where.push("origin_session = ?");
      args.push(opts.session);
    }
    if (opts.open) where.push(`status NOT IN (${OVER.map((x) => `'${x}'`).join(",")})`);
    const sql = `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return (this.db.query(sql).all(...args, opts.limit ?? 20) as Row[]).map(toJob);
  }

  /** The job the printer is working on now, if Edmund started it. */
  activeJob(): Job | null {
    const r = this.db
      .query("SELECT * FROM jobs WHERE status IN ('starting','printing') ORDER BY id DESC LIMIT 1")
      .get() as Row | null;
    return r ? toJob(r) : null;
  }

  /** Every job marked as printing, oldest first: normally one, more when an end went unseen. */
  printingJobs(): Job[] {
    return (
      this.db.query("SELECT * FROM jobs WHERE status = 'printing' ORDER BY id").all() as Row[]
    ).map(toJob);
  }

  /** The job Edmund is in the middle of sending to the printer, if any. */
  startingJob(): Job | null {
    const r = this.db
      .query("SELECT * FROM jobs WHERE status = 'starting' ORDER BY id DESC LIMIT 1")
      .get() as Row | null;
    return r ? toJob(r) : null;
  }

  /**
   * The newest job whose print ran before, did not finish, ended since
   * `sinceMs`, and goes by this task name on the printer: the one a person
   * has started again at the printer.
   */
  jobStartedAgain(task: string, sinceMs: number): Job | null {
    if (!task) return null;
    const r = this.db
      .query(
        `SELECT * FROM jobs WHERE started_ms IS NOT NULL AND status IN ('cancelled','failed','ended')
           AND ended_ms >= ? AND (remote_name = ? OR title = ?) ORDER BY ended_ms DESC, id DESC LIMIT 1`,
      )
      .get(sinceMs, task, task) as Row | null;
    return r ? toJob(r) : null;
  }

  /**
   * Jobs that ended since `sinceMs` and whose conversation has not been told:
   * an end is marked pending when it is seen and reported when it is told,
   * and a restart can fall between the two.
   */
  endsNotReported(sinceMs: number): Job[] {
    return (
      this.db
        .query(
          `SELECT j.* FROM jobs j WHERE j.ended_ms >= ?
             AND j.status IN (${OVER.map((x) => `'${x}'`).join(",")})
             AND EXISTS (SELECT 1 FROM events p WHERE p.job_id = j.id AND p.kind = 'end_pending'
               AND NOT EXISTS (SELECT 1 FROM events r WHERE r.job_id = j.id
                 AND r.kind = 'end_reported' AND r.id > p.id))
           ORDER BY j.id`,
        )
        .all(sinceMs) as Row[]
    ).map(toJob);
  }

  /** Prints the printer ran that Edmund did not start, newest first: when each began and how it ended. */
  outsidePrints(sinceMs: number, limit = 6): Array<{ ms: number; kind: string; detail: string }> {
    return (
      this.db
        .query(
          `SELECT ms, kind, detail FROM events WHERE kind IN ('outside_print_started','outside_print_ended')
             AND ms >= ? ORDER BY id DESC LIMIT ?`,
        )
        .all(sinceMs, limit) as Row[]
    ).map((r) => ({ ms: Number(r.ms), kind: String(r.kind), detail: String(r.detail) }));
  }

  /** The jobs filed under these work log entries. */
  jobsOfWork(workIds: number[]): Job[] {
    if (workIds.length === 0) return [];
    return (
      this.db
        .query(
          `SELECT * FROM jobs WHERE work_id IN (${workIds.map(() => "?").join(",")}) ORDER BY id`,
        )
        .all(...workIds) as Row[]
    ).map(toJob);
  }

  updateJob(id: number, patch: Partial<Omit<Job, "id" | "token" | "createdMs">>): void {
    const cols: Record<string, unknown> = {
      title: patch.title,
      file: patch.file,
      source: patch.source,
      plate: patch.plate,
      plate_type: patch.plateType,
      needs: patch.needs ? JSON.stringify(patch.needs) : undefined,
      prefer: patch.prefer ? JSON.stringify(patch.prefer) : undefined,
      estimate_s: patch.estimateS === undefined ? undefined : Math.round(patch.estimateS),
      weight_g: patch.weightG,
      settings: patch.settings ? JSON.stringify(patch.settings) : undefined,
      preview: patch.preview,
      status: patch.status,
      design_note: patch.designNote,
      remote_name: patch.remoteName,
      started_ms: patch.startedMs,
      ended_ms: patch.endedMs,
      end_note: patch.endNote,
      final_photo: patch.finalPhoto,
      timelapse: patch.timelapse,
      work_id: patch.workId,
      end_percent: patch.endPercent,
      outcome: patch.outcome?.slice(0, 600),
      attempts: patch.attempts,
    };
    const set = Object.entries(cols).filter(([, v]) => v !== undefined);
    if (set.length === 0) return;
    this.db
      .query(
        `UPDATE jobs SET ${set.map(([k]) => `${k} = ?`).join(", ")}, updated_ms = ? WHERE id = ?`,
      )
      .run(...(set.map(([, v]) => v) as Array<string | number | null>), Date.now(), id);
  }

  /** Move a job from one status to another only if it is still in the first. True if this caller won. */
  transition(id: number, from: JobStatus[], to: JobStatus): boolean {
    const r = this.db
      .query(
        `UPDATE jobs SET status = ?, updated_ms = ? WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`,
      )
      .run(to, Date.now(), id, ...from);
    return r.changes === 1;
  }

  /**
   * Hand a print that has not started to another conversation: that one
   * starts it and hears how it ends from now on. A yes is to the
   * conversation that asked, so asks made for it elsewhere stop counting and
   * the print waits for a new one. True when it moved.
   */
  moveJob(id: number, to: { session: string; chat: string }): boolean {
    const job = this.job(id);
    if (!job || job.originSession === to.session) return false;
    if (!["draft", "awaiting_approval", "approved", "declined"].includes(job.status)) return false;
    this.db.transaction(() => {
      this.db
        .query(
          "UPDATE jobs SET origin_session = ?, origin_chat = ?, status = 'draft', updated_ms = ? WHERE id = ?",
        )
        .run(to.session, to.chat, Date.now(), id);
      this.db
        .query(
          `UPDATE approvals SET status = 'expired' WHERE job_id = ? AND session_key != ?
             AND status IN ('pending','approved') AND action IN ('start','plate','filament')`,
        )
        .run(id, to.session);
      this.log("job_moved", `from ${job.originSession} to ${to.session}`, id);
    })();
    return true;
  }

  /* ── approvals ───────────────────────────────────────────────────────── */

  createApproval(a: {
    jobId: number | null;
    action: ApprovalAction;
    chatGuid: string;
    sessionKey: string;
    askedMs: number;
    askText: string;
    trays: string;
    plan: Plan | null;
    target?: string;
    frameMs?: number | null;
  }): Approval {
    // A new ask for the same job and action replaces any earlier one.
    this.db
      .query(
        `UPDATE approvals SET status = 'expired' WHERE status IN ('pending','approved') AND action = ?
           AND ((job_id IS NULL AND ? IS NULL) OR job_id = ?)`,
      )
      .run(a.action, a.jobId, a.jobId);
    const r = this.db
      .query(
        `INSERT INTO approvals (job_id, action, chat_guid, session_key, asked_ms, ask_text, trays, plan, target, frame_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        a.jobId,
        a.action,
        a.chatGuid,
        a.sessionKey,
        a.askedMs,
        a.askText,
        a.trays,
        a.plan ? JSON.stringify(a.plan) : "",
        a.target ?? "",
        a.frameMs ?? null,
      ) as Row;
    return this.approval(Number(r.id))!;
  }

  approval(id: number): Approval | null {
    const r = this.db.query("SELECT * FROM approvals WHERE id = ?").get(id) as Row | null;
    return r ? toApproval(r) : null;
  }

  /** The newest ask for this job and action that is still live (pending or approved). */
  liveApproval(jobId: number | null, action: ApprovalAction): Approval | null {
    const r = this.db
      .query(
        `SELECT * FROM approvals WHERE action = ? AND status IN ('pending','approved')
           AND ((job_id IS NULL AND ? IS NULL) OR job_id = ?) ORDER BY id DESC LIMIT 1`,
      )
      .get(action, jobId, jobId) as Row | null;
    return r ? toApproval(r) : null;
  }

  pendingApprovals(): Approval[] {
    return (
      this.db.query("SELECT * FROM approvals WHERE status = 'pending' ORDER BY id").all() as Row[]
    ).map(toApproval);
  }

  setAskGuid(id: number, guid: string): void {
    this.db.query("UPDATE approvals SET ask_guid = ? WHERE id = ?").run(guid, id);
  }

  decide(
    id: number,
    status: "approved" | "declined",
    by: string,
    text: string,
    ms: number,
  ): boolean {
    const r = this.db
      .query(
        "UPDATE approvals SET status = ?, decided_ms = ?, decided_by = ?, decided_text = ? WHERE id = ? AND status = 'pending'",
      )
      .run(status, ms, by, text.slice(0, 500), id);
    return r.changes === 1;
  }

  /** Spend an approval. True only for the one caller that moved it from approved to used. */
  consume(id: number): boolean {
    return (
      this.db
        .query("UPDATE approvals SET status = 'used' WHERE id = ? AND status = 'approved'")
        .run(id).changes === 1
    );
  }

  /** Give back an approval whose print never started, so the same yes can be used again. */
  restore(id: number): void {
    this.db
      .query("UPDATE approvals SET status = 'approved' WHERE id = ? AND status = 'used'")
      .run(id);
  }

  expire(id: number): void {
    this.db
      .query(
        "UPDATE approvals SET status = 'expired' WHERE id = ? AND status IN ('pending','approved')",
      )
      .run(id);
  }

  /* ── the work log ────────────────────────────────────────────────────── */

  createWork(w: {
    sessionKey: string;
    title: string;
    who: string;
    summary: string;
    filaments: WorkFilament[];
  }): Work {
    const now = Date.now();
    const r = this.db
      .query(
        `INSERT INTO work (session_key, title, who, summary, filaments, created_ms, touched_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        w.sessionKey,
        w.title.slice(0, 200),
        w.who.slice(0, 100),
        w.summary.slice(0, 600),
        JSON.stringify(w.filaments),
        now,
        now,
      ) as Row;
    const work = this.work(Number(r.id))!;
    this.log("work_filed", `#${work.id} ${work.title} for ${work.who || "unknown"}`);
    return work;
  }

  work(id: number): Work | null {
    const r = this.db.query("SELECT * FROM work WHERE id = ?").get(id) as Row | null;
    return r ? toWork(r) : null;
  }

  /** Entries touched since `sinceMs`, or that still have a job that is not over, newest first. */
  recentWork(sinceMs: number): Work[] {
    return (
      this.db
        .query(
          `SELECT * FROM work WHERE touched_ms >= ?
             OR id IN (SELECT work_id FROM jobs WHERE work_id IS NOT NULL
                       AND (updated_ms >= ? OR status IN ('starting','printing')))
           ORDER BY id DESC LIMIT 60`,
        )
        .all(sinceMs, sinceMs) as Row[]
    ).map(toWork);
  }

  updateWork(
    id: number,
    patch: Partial<Pick<Work, "title" | "who" | "summary" | "filaments">>,
  ): void {
    const cols: Record<string, unknown> = {
      title: patch.title?.slice(0, 200),
      who: patch.who?.slice(0, 100),
      summary: patch.summary?.slice(0, 600),
      filaments: patch.filaments ? JSON.stringify(patch.filaments) : undefined,
    };
    const set = Object.entries(cols).filter(([, v]) => v !== undefined);
    this.db
      .query(
        `UPDATE work SET ${set.map(([k]) => `${k} = ?, `).join("")}touched_ms = ? WHERE id = ?`,
      )
      .run(...(set.map(([, v]) => v) as string[]), Date.now(), id);
  }

  /** Work was done on this entry just now (a slice, a job, an ask), so it is not lapsing. */
  touchWork(id: number): void {
    this.db.query("UPDATE work SET touched_ms = ? WHERE id = ?").run(Date.now(), id);
  }

  /** Its conversation gave it up. A later touch does not reopen it. */
  closeWork(id: number, note: string): void {
    this.db
      .query("UPDATE work SET closed_ms = ?, close_note = ? WHERE id = ? AND closed_ms IS NULL")
      .run(Date.now(), note.slice(0, 300), id);
  }

  /* ── what the AMS held, and when it changed ──────────────────────────── */

  /** The AMS as last recorded, and when, to tell what changed while nobody was watching. */
  lastAmsState(): { fingerprint: string; trays: unknown[]; ms: number } | null {
    const r = this.db
      .query("SELECT ms, detail FROM events WHERE kind = 'ams_state' ORDER BY id DESC LIMIT 1")
      .get() as Row | null;
    const state = r ? json<{ fingerprint: string; trays: unknown[] } | null>(r.detail, null) : null;
    return state && r ? { ...state, ms: Number(r.ms) } : null;
  }

  /** Record what the AMS holds now, and each change that got it there, in words. */
  recordAms(state: { fingerprint: string; trays: unknown[] }, changes: string[]): void {
    for (const c of changes) this.log("ams_changed", c);
    this.log("ams_state", JSON.stringify(state));
  }

  amsChanges(sinceMs: number, limit = 8): Array<{ ms: number; detail: string }> {
    return (
      this.db
        .query(
          "SELECT ms, detail FROM events WHERE kind = 'ams_changed' AND ms >= ? ORDER BY id DESC LIMIT ?",
        )
        .all(sinceMs, limit) as Row[]
    ).map((r) => ({ ms: Number(r.ms), detail: String(r.detail) }));
  }

  /* ── people who approve their own prints ─────────────────────────────── */

  /**
   * Put someone forward to approve their own prints. It counts for nothing
   * until `confirmSelfApprover` records an approver's yes; asking again for
   * someone already allowed changes nothing.
   */
  proposeSelfApprover(handle: string, name: string, askId: number | null): void {
    this.db
      .query(
        `INSERT INTO self_approvers (handle, name, asked_ms, ask_id) VALUES (?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET name = excluded.name, asked_ms = excluded.asked_ms,
           ask_id = excluded.ask_id,
           granted_ms = CASE WHEN revoked_ms IS NULL THEN granted_ms ELSE NULL END,
           revoked_ms = NULL`,
      )
      .run(handle, name, Date.now(), askId);
  }

  /** An approver said yes. `askId` ties the yes to the ask it answered; null when the operator grants it directly. */
  confirmSelfApprover(handle: string, by: string, askId: number | null, ms = Date.now()): boolean {
    const changed = this.db
      .query(
        `UPDATE self_approvers SET granted_ms = ?, granted_by = ?
         WHERE handle = ? AND granted_ms IS NULL AND revoked_ms IS NULL
           AND ((ask_id IS NULL AND ? IS NULL) OR ask_id = ?)`,
      )
      .run(ms, by, handle, askId, askId).changes;
    if (changed === 1) this.log("self_approval_on", `${handle} by ${by}`);
    return changed === 1;
  }

  revokeSelfApprover(handle: string): boolean {
    const changed = this.db
      .query("UPDATE self_approvers SET revoked_ms = ? WHERE handle = ? AND revoked_ms IS NULL")
      .run(Date.now(), handle).changes;
    if (changed === 1) this.log("self_approval_off", handle);
    return changed === 1;
  }

  /** Everyone put forward and not revoked; `grantedMs` says which of them are allowed. */
  selfApprovers(): SelfApprover[] {
    return (
      this.db
        .query("SELECT * FROM self_approvers WHERE revoked_ms IS NULL ORDER BY asked_ms")
        .all() as Row[]
    ).map(toSelfApprover);
  }

  selfApproverByAsk(askId: number): SelfApprover | null {
    const r = this.db
      .query("SELECT * FROM self_approvers WHERE ask_id = ? AND revoked_ms IS NULL")
      .get(askId) as Row | null;
    return r ? toSelfApprover(r) : null;
  }

  /** True when an approver has allowed this handle to approve its own prints. */
  approvesOwnPrints(handle: string): boolean {
    return (
      this.db
        .query(
          "SELECT 1 FROM self_approvers WHERE handle = ? AND granted_ms IS NOT NULL AND revoked_ms IS NULL",
        )
        .get(handle) !== null
    );
  }

  /* ── watches ─────────────────────────────────────────────────────────── */

  addWatch(w: {
    sessionKey: string;
    kind: WatchKind;
    threshold?: number | null;
    slot?: number | null;
    note?: string;
    jobId?: number | null;
    printKey?: string;
    repeat?: boolean;
    auto?: boolean;
    baseline?: string;
  }): Watch {
    const r = this.db
      .query(
        `INSERT INTO watches (session_key, kind, threshold, slot, note, job_id, print_key, created_ms, repeat, auto, baseline)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        w.sessionKey,
        w.kind,
        w.threshold ?? null,
        w.slot ?? null,
        w.note ?? "",
        w.jobId ?? null,
        w.printKey ?? "",
        Date.now(),
        w.repeat ? 1 : 0,
        w.auto ? 1 : 0,
        w.baseline ?? "",
      ) as Row;
    return this.watch(Number(r.id))!;
  }

  watch(id: number): Watch | null {
    const r = this.db.query("SELECT * FROM watches WHERE id = ?").get(id) as Row | null;
    return r ? toWatch(r) : null;
  }

  activeWatches(session?: string): Watch[] {
    const rows = session
      ? this.db
          .query("SELECT * FROM watches WHERE active = 1 AND session_key = ? ORDER BY id")
          .all(session)
      : this.db.query("SELECT * FROM watches WHERE active = 1 ORDER BY id").all();
    return (rows as Row[]).map(toWatch);
  }

  /** Record a firing; a one-shot watch goes inactive. True if this call fired it. */
  markFired(id: number, ms: number): boolean {
    const w = this.watch(id);
    if (!w?.active) return false;
    if (w.repeat) {
      this.db.query("UPDATE watches SET fired_ms = ? WHERE id = ?").run(ms, id);
      return true;
    }
    return (
      this.db
        .query("UPDATE watches SET fired_ms = ?, active = 0 WHERE id = ? AND active = 1")
        .run(ms, id).changes === 1
    );
  }

  setBaseline(id: number, baseline: string): void {
    this.db.query("UPDATE watches SET baseline = ? WHERE id = ?").run(baseline, id);
  }

  /** Tie a watch set between prints to the print that just started. */
  bindPrint(id: number, printKey: string): void {
    this.db
      .query("UPDATE watches SET print_key = ? WHERE id = ? AND print_key = ''")
      .run(printKey, id);
  }

  removeWatch(id: number, session: string): boolean {
    return (
      this.db
        .query("UPDATE watches SET active = 0 WHERE id = ? AND session_key = ? AND active = 1")
        .run(id, session).changes === 1
    );
  }

  /**
   * A new print retires every watch bound to an earlier one. Those can no
   * longer fire, and the state and error watches each start sets would
   * otherwise pile up, one more per print.
   */
  retireEarlierPrintWatches(printKey: string): void {
    this.db
      .query(
        "UPDATE watches SET active = 0 WHERE active = 1 AND kind != 'filament' AND print_key != '' AND print_key != ?",
      )
      .run(printKey);
  }

  /** Watches tied to a print end with it. */
  endPrintWatches(printKey: string): void {
    this.db
      .query("UPDATE watches SET active = 0 WHERE print_key = ? AND kind IN ('progress','layer')")
      .run(printKey);
  }
}

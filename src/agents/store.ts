import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../db/open.ts";
import { inThreads, threadsOf } from "../sessions/key.ts";
import { genId } from "../util/ids.ts";
import { JOB_TABLES, createJobTables, insertPost } from "./job-schema.ts";
import type { Stopper } from "./job-types.ts";
import {
  type Agent,
  type AgentInput,
  type AgentLimits,
  type AgentStatus,
  MODEL_ENGINE,
} from "./types.ts";

/**
 * SQLite-backed store for sub-agents. Mirrors the cron/store.ts pattern so
 * the codebase has one style for persistent queues: create on init, WAL
 * mode, plain prepared statements, explicit row-to-type mapping.
 *
 * `team_id` is the job a helper works on (job-store.ts). Rows from before
 * 2026-12-30 have a team's id or none, and no job.
 */
export class AgentStore {
  /** For the job's own tables, over this connection (job-store.ts). */
  readonly db: Database;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = openDb(join(dataDir, "db", "agents.db"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        parent_session_key TEXT NOT NULL,
        task TEXT NOT NULL,
        status TEXT NOT NULL,
        pid INTEGER,
        spawned_at INTEGER NOT NULL,
        finished_at INTEGER,
        sandbox_path TEXT NOT NULL,
        result_path TEXT NOT NULL,
        log_path TEXT NOT NULL,
        exit_code INTEGER,
        team_id TEXT,
        role TEXT,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS agents_session_status_idx
        ON agents(parent_session_key, status);
      CREATE INDEX IF NOT EXISTS agents_team_idx ON agents(team_id);
    `);
    try {
      this.db.exec("ALTER TABLE agents ADD COLUMN cost_usd REAL");
    } catch {
      // Column already exists.
    }
    // Liveness: the runner stamps this on its CLI's output, so the reaper can
    // tell a quiet agent from a working one. Before it existed the reaper
    // went by age alone and killed 33 of 35 agents mid-work.
    try {
      this.db.exec("ALTER TABLE agents ADD COLUMN heartbeat_at INTEGER");
    } catch {
      // Column already exists.
    }
    // Why a run ended early (reaped, canceled), for what is said of it.
    try {
      this.db.exec("ALTER TABLE agents ADD COLUMN stop_reason TEXT");
    } catch {
      // Column already exists.
    }
    // Resuming a run that a shutdown cut off (agents/resume.ts): the CLI's id
    // for the conversation, how often it has been started again, and when.
    for (const column of [
      "cli_session_id TEXT",
      "resume_count INTEGER NOT NULL DEFAULT 0",
      "resumed_at INTEGER",
      "interrupted_at INTEGER",
      // What runs it (types.ts AgentEngine). Null on rows from before the
      // column, which all ran the agent model.
      "engine TEXT",
      // What the person sees it called. Null when whoever started it did not say.
      "title TEXT",
      // Waiting for a place to run (agents/capacity.ts).
      "queued_at INTEGER",
      // What the channel and the person call it, and what it says it is doing.
      "name TEXT",
      "status_line TEXT",
      // The post it handed its work in with (finish_work). Null until it has.
      "report_seq INTEGER",
      // Waiting for a trigger to start it (agents/triggers.ts).
      "held_at INTEGER",
      // It carries on a copy of the conversation that started it.
      "copy INTEGER NOT NULL DEFAULT 0",
    ]) {
      try {
        this.db.exec(`ALTER TABLE agents ADD COLUMN ${column}`);
      } catch {
        // Column already exists.
      }
    }
    createJobTables(this.db);
  }

  create(
    input: AgentInput,
    paths: { id?: string; sandboxPath: string; resultPath: string; logPath: string },
  ): Agent {
    const agent: Agent = {
      id: paths.id ?? randomId(),
      parentSessionKey: input.parentSessionKey,
      task: input.task,
      status: "pending",
      pid: null,
      spawnedAt: Date.now(),
      finishedAt: null,
      sandboxPath: paths.sandboxPath,
      resultPath: paths.resultPath,
      logPath: paths.logPath,
      exitCode: null,
      teamId: input.teamId ?? null,
      role: input.role ?? null,
      title: input.title?.trim() || null,
      deliveredAt: null,
      heartbeatAt: null,
      stopReason: null,
      cliSessionId: input.continueSession ?? null,
      resumeCount: 0,
      resumedAt: null,
      interruptedAt: null,
      engine: input.engine ?? MODEL_ENGINE,
      queuedAt: input.waiting || input.held ? Date.now() : null,
      heldAt: input.held ? Date.now() : null,
      copy: input.copyOf !== undefined,
      name: input.name ?? null,
      statusLine: null,
      reportSeq: null,
    };
    this.db
      .query(
        `INSERT INTO agents(id, parent_session_key, task, status, pid, spawned_at, finished_at,
         sandbox_path, result_path, log_path, exit_code, team_id, role, delivered_at, engine,
         cli_session_id, title, queued_at, name, held_at, copy)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        agent.id,
        agent.parentSessionKey,
        agent.task,
        agent.status,
        null,
        agent.spawnedAt,
        null,
        agent.sandboxPath,
        agent.resultPath,
        agent.logPath,
        null,
        agent.teamId,
        agent.role,
        null,
        agent.engine,
        agent.cliSessionId,
        agent.title,
        agent.queuedAt,
        agent.name,
        agent.heldAt,
        agent.copy ? 1 : 0,
      );
    return agent;
  }

  get(id: string): Agent | null {
    const row = this.db.query("SELECT * FROM agents WHERE id = ?").get(id);
    return row ? rowToAgent(row as RawRow) : null;
  }

  list(
    filter: {
      parentSessionKey?: string;
      /** Sent off from this thread, or from one of its tasks. */
      within?: string;
      status?: AgentStatus;
      teamId?: string;
      limit?: number;
    } = {},
  ): Agent[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (filter.parentSessionKey) {
      clauses.push("parent_session_key = ?");
      args.push(filter.parentSessionKey);
    }
    if (filter.within) {
      clauses.push(inThreads("parent_session_key"));
      args.push(...threadsOf(filter.within));
    }
    if (filter.status) {
      clauses.push("status = ?");
      args.push(filter.status);
    }
    if (filter.teamId) {
      clauses.push("team_id = ?");
      args.push(filter.teamId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM agents ${where} ORDER BY spawned_at DESC LIMIT ?`)
      .all(...args, filter.limit ?? -1);
    return (rows as RawRow[]).map(rowToAgent);
  }

  /**
   * pending → running, for the runner that is starting. False when the row
   * was already settled (a slow start the reaper gave up on, or a cancel):
   * that runner must not start the model.
   */
  claimRunning(id: string, pid: number): boolean {
    const res = this.db
      .query("UPDATE agents SET status='running', pid=? WHERE id=? AND status='pending'")
      .run(pid, id);
    return Number(res.changes ?? 0) > 0;
  }

  /** Agents that have not settled, oldest first. */
  listActive(): Agent[] {
    const rows = this.db
      .query("SELECT * FROM agents WHERE status IN ('pending','running') ORDER BY spawned_at ASC")
      .all();
    return (rows as RawRow[]).map(rowToAgent);
  }

  /** The runners at work. Each outlives a restart of the daemon. */
  runningPids(): number[] {
    const rows = this.db
      .query("SELECT pid FROM agents WHERE status='running' AND pid IS NOT NULL")
      .all() as { pid: number }[];
    return rows.map((r) => r.pid);
  }

  /** Started and not settled, on one engine. One that waits is not started. */
  countRunning(engine: string): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS n FROM agents
         WHERE status IN ('pending','running') AND queued_at IS NULL AND COALESCE(engine, ?) = ?`,
      )
      .get(MODEL_ENGINE, engine) as { n: number };
    return row.n;
  }

  /** Agents waiting for a place to run, less those a trigger has yet to start. */
  countWaiting(): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS n FROM agents
         WHERE status='pending' AND queued_at IS NOT NULL AND held_at IS NULL`,
      )
      .get() as { n: number };
    return row.n;
  }

  /** A waiting agent gets its place: its time starts now. Null when it had
   *  been canceled or started meanwhile. */
  leaveLine(id: string, atMs = Date.now()): Agent | null {
    const res = this.db
      .query(
        `UPDATE agents SET queued_at=NULL,
           spawned_at=CASE WHEN resumed_at IS NULL THEN ?1 ELSE spawned_at END,
           resumed_at=CASE WHEN resumed_at IS NULL THEN NULL ELSE ?1 END
         WHERE id=?2 AND status='pending' AND queued_at IS NOT NULL AND held_at IS NULL`,
      )
      .run(atMs, id);
    return Number(res.changes ?? 0) > 0 ? this.get(id) : null;
  }

  /** What a trigger was holding may start: it is in line from now. */
  release(id: string, atMs = Date.now()): boolean {
    const res = this.db
      .query(
        "UPDATE agents SET held_at=NULL, queued_at=? WHERE id=? AND status='pending' AND held_at IS NOT NULL",
      )
      .run(atMs, id);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * One that ended has more to do: it is in line again, to carry its own
   * conversation on. False when it had not ended.
   */
  reopen(id: string, atMs = Date.now()): boolean {
    const res = this.db
      .query(
        `UPDATE agents SET status='pending', finished_at=NULL, exit_code=NULL, pid=NULL,
           heartbeat_at=NULL, interrupted_at=NULL, stop_reason=NULL, report_seq=NULL,
           resume_count=0, resumed_at=?1, queued_at=?1
         WHERE id=?2 AND status IN ('done','failed','canceled')`,
      )
      .run(atMs, id);
    return Number(res.changes ?? 0) > 0;
  }

  /** Another task in place of the one it had. What it had handed in was for that one. */
  setTask(id: string, task: string): void {
    this.db.query("UPDATE agents SET task=?, report_seq=NULL WHERE id=?").run(task, id);
  }

  /** The CLI named its conversation: what a resume of this run asks for. */
  setCliSession(id: string, cliSessionId: string): void {
    this.db.query("UPDATE agents SET cli_session_id=? WHERE id=?").run(cliSessionId, id);
  }

  /**
   * The runner was stopped by a signal and nobody had settled its row: the
   * run was cut off, not ended. The row stays active for the next daemon to
   * resume. False when it had settled meanwhile, or is another runner's by
   * now: one that was stopped and then given more to do.
   */
  markInterrupted(id: string, pid: number, atMs = Date.now()): boolean {
    const res = this.db
      .query("UPDATE agents SET interrupted_at=? WHERE id=? AND pid=? AND status='running'")
      .run(atMs, id, pid);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * Take a cut-off run back to `pending` for a new runner to claim, counting
   * the resume. Only from the state the caller judged: still active, and
   * still holding the pid of the runner it found gone. Two resumers, or a
   * resumer and a runner that came up meanwhile, cannot both win. Null when
   * the row had moved.
   */
  claimResume(id: string, judged: { pid: number | null }, atMs = Date.now()): Agent | null {
    return this.immediate(() => {
      const row = this.db.query("SELECT status, pid FROM agents WHERE id=?").get(id) as {
        status: AgentStatus;
        pid: number | null;
      } | null;
      if (!row || (row.status !== "pending" && row.status !== "running")) return null;
      if ((row.pid ?? null) !== (judged.pid ?? null)) return null;
      this.db
        .query(
          `UPDATE agents SET status='pending', pid=NULL, heartbeat_at=NULL, interrupted_at=NULL,
             stop_reason=NULL, resume_count=resume_count+1, resumed_at=?
           WHERE id=?`,
        )
        .run(atMs, id);
      return this.get(id);
    });
  }

  /** The runner saw its CLI produce output. */
  heartbeat(id: string, atMs = Date.now()): void {
    this.db.query("UPDATE agents SET heartbeat_at=? WHERE id=? AND status='running'").run(atMs, id);
  }

  /**
   * Settle an agent that is still pending or running. The runner's exit, its
   * SIGTERM handler, the reaper, a spawn failure and the cancel paths can all
   * reach the same row at the same moment; only the caller that gets a
   * result notifies the parent, so one agent never wakes it twice.
   *
   * Returns the pid the row held when it was settled: the process to stop. A
   * pid read before this call can be stale (a pending row claimed by its
   * runner in between has no pid in the earlier read). `onlyFrom` settles
   * only from the status the caller judged: the reaper's "never started"
   * must not land on a runner that has just started.
   *
   * One that did not hand its work in is said so in its job's channel here,
   * in the same write: every way a helper can end comes through this, so
   * whoever waits on it hears of all of them.
   */
  finishIfActive(
    id: string,
    status: "done" | "failed" | "canceled",
    exitCode: number | null,
    stopReason: string | null = null,
    onlyFrom?: AgentStatus,
    by: Stopper | "harness" = "harness",
  ): { pid: number | null; from: AgentStatus } | null {
    return this.immediate(() => {
      const row = this.db.query("SELECT status, pid, team_id FROM agents WHERE id=?").get(id) as {
        status: AgentStatus;
        pid: number | null;
        team_id: string | null;
      } | null;
      if (!row || (row.status !== "pending" && row.status !== "running")) return null;
      if (onlyFrom && row.status !== onlyFrom) return null;
      this.db
        .query(
          `UPDATE agents SET status=?, finished_at=?, exit_code=?, pid=NULL,
             stop_reason=COALESCE(?, stop_reason)
           WHERE id=?`,
        )
        .run(status, Date.now(), exitCode, stopReason, id);
      if (status !== "done" && row.team_id && this.hasJob(row.team_id)) {
        insertPost(this.db, {
          jobId: row.team_id,
          author: "harness",
          kind: "ended",
          body: { agent: id, status, why: stopReason ?? "it stopped without saying why", by },
        });
      }
      return { pid: row.pid, from: row.status };
    });
  }

  private hasJob(id: string): boolean {
    return this.db.query("SELECT 1 FROM jobs WHERE id = ?").get(id) !== null;
  }

  setStatusLine(id: string, line: string): void {
    this.db.query("UPDATE agents SET status_line=? WHERE id=?").run(line, id);
  }

  /** It handed its work in, in this post. */
  setReport(id: string, seq: number): void {
    this.db.query("UPDATE agents SET report_seq=? WHERE id=?").run(seq, id);
  }

  /**
   * Run `fn` in one IMMEDIATE transaction: the write lock is taken up front,
   * so a decision read inside it holds until it commits, against runners in
   * other processes too.
   */
  immediate<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  /** Every agent a conversation or its tasks sent off. Returns how many. */
  erase(sessionKey: string): number {
    const mine = threadsOf(sessionKey);
    const theirs = `FROM agents WHERE ${inThreads("parent_session_key")}`;
    return this.immediate(() => {
      const jobs = `(SELECT id FROM jobs WHERE ${inThreads("session_key")})`;
      for (const table of JOB_TABLES) {
        this.db.query(`DELETE FROM ${table} WHERE job_id IN ${jobs}`).run(...mine);
      }
      this.db.query(`DELETE FROM jobs WHERE ${inThreads("session_key")}`).run(...mine);
      this.db.query("DELETE FROM link_wishes WHERE session_key = ?").run(sessionKey);
      return this.db.query(`DELETE ${theirs}`).run(...mine).changes;
    });
  }

  close(): void {
    this.db.close();
  }

  /** CLI-reported spend for this agent's run (from its result event). */
  setCostUsd(id: string, costUsd: number): void {
    this.db.query("UPDATE agents SET cost_usd=? WHERE id=?").run(costUsd, id);
  }

  markDelivered(id: string): void {
    this.db.query("UPDATE agents SET delivered_at=? WHERE id=?").run(Date.now(), id);
  }

  /**
   * Agents the reaper should stop: pending past `pendingStaleMs` (never
   * started), running with no output for `idleMs`, or running past
   * `maxRunMs` whatever they are doing. A row from before heartbeats counts
   * its age from the spawn, and a resumed run counts from its resume: the
   * time it was down is not time it ran.
   */
  listStuck(opts: AgentLimits, now = Date.now()): Agent[] {
    const rows = this.db
      .query(
        `SELECT * FROM agents
         WHERE (status='pending' AND queued_at IS NULL AND COALESCE(resumed_at, spawned_at) < ?)
            OR (status='running' AND (COALESCE(heartbeat_at, resumed_at, spawned_at) < ?
                                      OR COALESCE(resumed_at, spawned_at) < ?))`,
      )
      .all(now - opts.pendingStaleMs, now - opts.idleMs, now - opts.maxRunMs);
    return (rows as RawRow[]).map(rowToAgent);
  }

  /** Everyone on a job, in the order they were started. */
  listTeam(teamId: string): Agent[] {
    const rows = this.db.query("SELECT * FROM agents WHERE team_id = ? ORDER BY rowid").all(teamId);
    return (rows as RawRow[]).map(rowToAgent);
  }
}

type RawRow = {
  id: string;
  parent_session_key: string;
  task: string;
  status: AgentStatus;
  pid: number | null;
  spawned_at: number;
  finished_at: number | null;
  sandbox_path: string;
  result_path: string;
  log_path: string;
  exit_code: number | null;
  team_id: string | null;
  role: string | null;
  title: string | null;
  delivered_at: number | null;
  heartbeat_at: number | null;
  stop_reason: string | null;
  cli_session_id: string | null;
  engine: string | null;
  resume_count: number | null;
  resumed_at: number | null;
  interrupted_at: number | null;
  queued_at: number | null;
  name: string | null;
  status_line: string | null;
  report_seq: number | null;
  held_at: number | null;
  copy: number | null;
};

function rowToAgent(row: RawRow): Agent {
  return {
    id: row.id,
    parentSessionKey: row.parent_session_key,
    task: row.task,
    status: row.status,
    pid: row.pid,
    spawnedAt: row.spawned_at,
    finishedAt: row.finished_at,
    sandboxPath: row.sandbox_path,
    resultPath: row.result_path,
    logPath: row.log_path,
    exitCode: row.exit_code,
    teamId: row.team_id,
    role: row.role,
    title: row.title ?? null,
    deliveredAt: row.delivered_at,
    heartbeatAt: row.heartbeat_at ?? null,
    stopReason: row.stop_reason ?? null,
    cliSessionId: row.cli_session_id ?? null,
    resumeCount: row.resume_count ?? 0,
    resumedAt: row.resumed_at ?? null,
    interruptedAt: row.interrupted_at ?? null,
    engine: row.engine || MODEL_ENGINE,
    queuedAt: row.queued_at ?? null,
    name: row.name ?? null,
    statusLine: row.status_line ?? null,
    reportSeq: row.report_seq ?? null,
    heldAt: row.held_at ?? null,
    copy: row.copy === 1,
  };
}

function randomId(): string {
  return genId("agent");
}

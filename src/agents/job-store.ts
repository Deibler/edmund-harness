import { randomBytes } from "node:crypto";
import { inThreads, threadsOf } from "../sessions/key.ts";
import { type RawPost, insertPost, rowToPost } from "./job-schema.ts";
import type {
  Claim,
  Job,
  NewPost,
  NewTrigger,
  Post,
  PostKind,
  Stopper,
  Trigger,
  TriggerAction,
  TriggerEvent,
} from "./job-types.ts";
import type { AgentStore } from "./store.ts";

/**
 * Jobs, their posts and who has read what, in the helpers' own database and
 * over the same connection, so a helper settling and the job hearing of it are
 * one write.
 */
export class JobStore {
  constructor(readonly agents: AgentStore) {}

  private get db() {
    return this.agents.db;
  }

  create(input: {
    sessionKey: string;
    title: string;
    outcome?: string | null;
    topics?: string[];
    quiet?: boolean;
  }): Job {
    const id = newJobId();
    this.db
      .query(
        "INSERT INTO jobs(id, session_key, title, outcome, topics, created_at, quiet) VALUES (?,?,?,?,?,?,?)",
      )
      .run(
        id,
        input.sessionKey,
        input.title,
        input.outcome ?? null,
        JSON.stringify(input.topics ?? []),
        Date.now(),
        input.quiet ? 1 : 0,
      );
    return this.get(id)!;
  }

  get(id: string): Job | null {
    const row = this.db.query("SELECT * FROM jobs WHERE id = ?").get(id) as RawJob | null;
    return row ? rowToJob(row) : null;
  }

  /** Newest first. `within` is a conversation and its tasks. */
  list(filter: { within?: string; open?: boolean; limit?: number } = {}): Job[] {
    const where = [
      ...(filter.within ? [inThreads("session_key")] : []),
      ...(filter.open ? ["ended_at IS NULL"] : []),
    ];
    const rows = this.db
      .query(
        `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...(filter.within ? threadsOf(filter.within) : []), filter.limit ?? -1);
    return (rows as RawJob[]).map(rowToJob);
  }

  /** The jobs of a conversation with more than one helper on them, by id, and
   *  what each is called and is for. Null for a team from before there were jobs. */
  shared(within: string): Map<string, { title: string | null; about: string | null }> {
    const rows = this.db
      .query(
        `SELECT a.team_id AS id, j.title, j.outcome AS about FROM agents a LEFT JOIN jobs j ON j.id = a.team_id
         WHERE a.team_id IS NOT NULL AND ${inThreads("a.parent_session_key")}
         GROUP BY a.team_id HAVING COUNT(*) > 1`,
      )
      .all(...threadsOf(within)) as Array<{
      id: string;
      title: string | null;
      about: string | null;
    }>;
    return new Map(rows.map(({ id, ...job }) => [id, job]));
  }

  addTopics(id: string, topics: string[]): void {
    const job = this.get(id);
    if (!job) return;
    const all = [...new Set([...job.topics, ...topics])];
    this.db.query("UPDATE jobs SET topics=? WHERE id=?").run(JSON.stringify(all), id);
  }

  /** Nobody is working on it. True for the one caller that ended it. */
  end(id: string, stoppedBy: Stopper | null = null): boolean {
    const res = this.db
      .query("UPDATE jobs SET ended_at=?, stopped_by=? WHERE id=? AND ended_at IS NULL")
      .run(Date.now(), stoppedBy, id);
    return Number(res.changes ?? 0) > 0;
  }

  reopen(id: string): void {
    this.db.query("UPDATE jobs SET ended_at=NULL, stopped_by=NULL WHERE id=?").run(id);
  }

  post(input: NewPost, at?: number): Post {
    return insertPost(this.db, input, at);
  }

  getPost(seq: number): Post | null {
    const row = this.db.query("SELECT * FROM posts WHERE seq = ?").get(seq) as RawPost | null;
    return row ? rowToPost(row) : null;
  }

  /** In the order they were written. `limit` keeps the newest. */
  posts(
    jobId: string,
    filter: { after?: number; author?: string; kinds?: PostKind[]; limit?: number } = {},
  ): Post[] {
    const kinds = filter.kinds ?? [];
    const rows = this.db
      .query(
        `SELECT * FROM posts WHERE job_id = ? AND seq > ?
           ${filter.author ? "AND author = ?" : ""}
           ${kinds.length ? `AND kind IN (${kinds.map(() => "?").join(",")})` : ""}
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(
        jobId,
        filter.after ?? 0,
        ...(filter.author ? [filter.author] : []),
        ...kinds,
        filter.limit ?? -1,
      );
    return (rows as RawPost[]).map(rowToPost).reverse();
  }

  lastSeq(jobId: string): number {
    const row = this.db.query("SELECT MAX(seq) AS seq FROM posts WHERE job_id = ?").get(jobId);
    return (row as { seq: number | null }).seq ?? 0;
  }

  markWrong(seq: number, why: string): void {
    this.db.query("UPDATE posts SET wrong_at=?, wrong_why=? WHERE seq=?").run(Date.now(), why, seq);
  }

  /** How far a helper has read. */
  readTo(jobId: string, agentId: string): number {
    const row = this.db
      .query("SELECT seq FROM post_reads WHERE job_id = ? AND agent_id = ?")
      .get(jobId, agentId) as { seq: number } | null;
    return row?.seq ?? 0;
  }

  markRead(jobId: string, agentId: string, seq: number): void {
    this.db
      .query(
        `INSERT INTO post_reads(job_id, agent_id, seq) VALUES (?,?,?)
         ON CONFLICT(job_id, agent_id) DO UPDATE SET seq = MAX(seq, excluded.seq)`,
      )
      .run(jobId, agentId, seq);
  }

  /** What Edmund has not had yet, over every job, oldest first. */
  unheard(): Array<{ post: Post; ringId: string | null }> {
    const rows = this.db.query("SELECT * FROM posts WHERE heard_at IS NULL ORDER BY seq").all();
    return (rows as Array<RawPost & { ring_id: string | null }>).map((row) => ({
      post: rowToPost(row),
      ringId: row.ring_id,
    }));
  }

  /** These posts go to Edmund in the wake-up of this id (news.ts). */
  setRing(seqs: number[], ringId: string): void {
    const q = this.db.query("UPDATE posts SET ring_id=? WHERE seq=? AND heard_at IS NULL");
    for (const seq of seqs) q.run(ringId, seq);
  }

  /** Edmund has them. One already on its way to him in a wake-up stays with it. */
  markHeard(seqs: number[], ringId: string | null = null): void {
    const q = this.db.query(
      "UPDATE posts SET heard_at=? WHERE seq=? AND heard_at IS NULL AND ring_id IS ?",
    );
    for (const seq of seqs) q.run(Date.now(), seq, ringId);
  }

  claims(jobId: string): Claim[] {
    const rows = this.db
      .query("SELECT part, agent_id, at FROM claims WHERE job_id = ? ORDER BY at")
      .all(jobId) as Array<{ part: string; agent_id: string; at: number }>;
    return rows.map((r) => ({ part: r.part, agentId: r.agent_id, at: r.at }));
  }

  /** Put a part in a helper's name, over whoever had it. */
  setClaim(jobId: string, key: string, claim: Claim): void {
    this.db
      .query("INSERT OR REPLACE INTO claims(job_id, key, part, agent_id, at) VALUES (?,?,?,?,?)")
      .run(jobId, key, claim.part, claim.agentId, claim.at);
  }

  claimOn(jobId: string, key: string): Claim | null {
    const row = this.db
      .query("SELECT part, agent_id, at FROM claims WHERE job_id = ? AND key = ?")
      .get(jobId, key) as { part: string; agent_id: string; at: number } | null;
    return row ? { part: row.part, agentId: row.agent_id, at: row.at } : null;
  }

  addTrigger(jobId: string, t: NewTrigger, after: number): void {
    this.db
      .query(
        `INSERT INTO triggers(job_id, event, who, topic, minutes, action, to_agent, text, every_time, after_seq)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        jobId,
        t.when,
        t.who,
        t.topic,
        t.minutes,
        t.action,
        t.to,
        t.text,
        t.everyTime ? 1 : 0,
        after,
      );
  }

  /** In the order they were set. */
  triggers(jobId: string): Trigger[] {
    const rows = this.db.query("SELECT * FROM triggers WHERE job_id = ? ORDER BY id").all(jobId);
    if (rows.length === 0) return [];
    const fires = this.db
      .query("SELECT trigger_id, at FROM trigger_fires WHERE job_id = ? ORDER BY at")
      .all(jobId) as Array<{ trigger_id: number; at: number }>;
    return (rows as RawTrigger[]).map((row) =>
      rowToTrigger(
        row,
        fires.filter((f) => f.trigger_id === row.id).map((f) => f.at),
      ),
    );
  }

  /** Put on record that it went off for this. False when it already had. */
  recordFire(trigger: Trigger, ref: string, at: number): boolean {
    const res = this.db
      .query("INSERT OR IGNORE INTO trigger_fires(job_id, trigger_id, ref, at) VALUES (?,?,?,?)")
      .run(trigger.jobId, trigger.id, ref, at);
    return Number(res.changes ?? 0) > 0;
  }

  /** It will not go off again. */
  endTrigger(id: number): void {
    this.db.query("UPDATE triggers SET over=1 WHERE id=?").run(id);
  }

  endTriggers(jobId: string): void {
    this.db.query("UPDATE triggers SET over=1 WHERE job_id=?").run(jobId);
  }
}

type RawTrigger = {
  id: number;
  job_id: string;
  event: TriggerEvent;
  who: string | null;
  topic: string | null;
  minutes: number | null;
  action: TriggerAction;
  to_agent: string | null;
  text: string | null;
  every_time: number;
  after_seq: number;
  over: number;
};

function rowToTrigger(row: RawTrigger, fired: number[]): Trigger {
  return {
    id: row.id,
    jobId: row.job_id,
    when: row.event,
    who: row.who,
    topic: row.topic,
    minutes: row.minutes,
    action: row.action,
    to: row.to_agent,
    text: row.text,
    everyTime: row.every_time === 1,
    after: row.after_seq,
    fired,
    over: row.over === 1,
  };
}

type RawJob = {
  id: string;
  session_key: string;
  title: string;
  outcome: string | null;
  topics: string;
  created_at: number;
  ended_at: number | null;
  stopped_by: Stopper | null;
  quiet: number;
};

function rowToJob(row: RawJob): Job {
  return {
    id: row.id,
    sessionKey: row.session_key,
    title: row.title,
    outcome: row.outcome,
    topics: JSON.parse(row.topics) as string[],
    createdAt: row.created_at,
    endedAt: row.ended_at,
    stoppedBy: row.stopped_by,
    quiet: row.quiet === 1,
  };
}

/** 128 random bits: a job's page is found by this and nothing else. */
function newJobId(): string {
  return BigInt(`0x${randomBytes(16).toString("hex")}`)
    .toString(36)
    .padStart(25, "0");
}

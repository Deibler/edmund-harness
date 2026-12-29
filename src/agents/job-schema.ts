/** The tables a job and its channel are kept in, beside the helpers' own (store.ts). */
import type { Database } from "bun:sqlite";
import type { NewPost, Post, PostBody, PostKind } from "./job-types.ts";

/** What is kept of a job by its id, and goes with it. */
export const JOB_TABLES = [
  "posts",
  "post_reads",
  "claims",
  "triggers",
  "trigger_fires",
  "job_links",
] as const;

export function createJobTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      title TEXT NOT NULL,
      outcome TEXT,
      topics TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      ended_at INTEGER,
      stopped_by TEXT,
      quiet INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS jobs_session_idx ON jobs(session_key, created_at);
    CREATE INDEX IF NOT EXISTS jobs_open_idx ON jobs(created_at) WHERE ended_at IS NULL;
    CREATE TABLE IF NOT EXISTS posts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      to_agent TEXT,
      urgent INTEGER NOT NULL DEFAULT 0,
      reply_to INTEGER,
      at INTEGER NOT NULL,
      wrong_at INTEGER,
      wrong_why TEXT,
      -- Edmund's own reading of it: the wake-up that carries it (news.ts), and
      -- when he had it.
      ring_id TEXT,
      heard_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS posts_job_idx ON posts(job_id, seq);
    CREATE INDEX IF NOT EXISTS posts_unheard_idx ON posts(job_id) WHERE heard_at IS NULL;
    -- How far each helper has read.
    CREATE TABLE IF NOT EXISTS post_reads (
      job_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (job_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS claims (
      job_id TEXT NOT NULL,
      key TEXT NOT NULL,
      part TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (job_id, key)
    );
    CREATE TABLE IF NOT EXISTS triggers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      event TEXT NOT NULL,
      who TEXT,
      topic TEXT,
      minutes INTEGER,
      action TEXT NOT NULL,
      to_agent TEXT,
      text TEXT,
      every_time INTEGER NOT NULL DEFAULT 0,
      after_seq INTEGER NOT NULL,
      over INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS triggers_job_idx ON triggers(job_id);
    -- Each thing a trigger has gone off for, so that it goes off for it once.
    CREATE TABLE IF NOT EXISTS trigger_fires (
      job_id TEXT NOT NULL,
      trigger_id INTEGER NOT NULL,
      ref TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (trigger_id, ref)
    );
    -- The link a job can be followed by (job-links.ts), and its picture.
    CREATE TABLE IF NOT EXISTS job_links (
      job_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      about TEXT NOT NULL,
      at INTEGER NOT NULL,
      opened_at INTEGER,
      picture BLOB
    );
    -- Whether a person wants links: \`off\` since they said not to, and when
    -- they last asked for one or looked at a job.
    CREATE TABLE IF NOT EXISTS link_wishes (
      session_key TEXT PRIMARY KEY,
      off INTEGER NOT NULL DEFAULT 0,
      since INTEGER NOT NULL
    );
  `);
}

export type RawPost = {
  seq: number;
  job_id: string;
  author: string;
  kind: PostKind;
  body: string;
  to_agent: string | null;
  urgent: number;
  reply_to: number | null;
  at: number;
  wrong_at: number | null;
  wrong_why: string | null;
};

export function rowToPost(row: RawPost): Post {
  return {
    seq: row.seq,
    jobId: row.job_id,
    author: row.author,
    kind: row.kind,
    body: JSON.parse(row.body) as PostBody[PostKind],
    to: row.to_agent,
    urgent: row.urgent === 1,
    replyTo: row.reply_to,
    at: row.at,
    wrong: row.wrong_at === null ? null : { at: row.wrong_at, why: row.wrong_why ?? "" },
  } as Post;
}

/**
 * The one insert. What Edmund wrote, and anything in a quiet job, is heard as
 * it is written: he is never woken with his own words.
 */
export function insertPost(db: Database, post: NewPost, at = Date.now()): Post {
  const row = db
    .query(
      `INSERT INTO posts(job_id, author, kind, body, to_agent, urgent, reply_to, at, heard_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,
         CASE WHEN ?2 = 'edmund' OR (SELECT quiet FROM jobs WHERE id = ?1) = 1 THEN ?8 END)
       RETURNING *`,
    )
    .get(
      post.jobId,
      post.author,
      post.kind,
      JSON.stringify(post.body),
      post.to ?? null,
      post.urgent ? 1 : 0,
      post.replyTo ?? null,
      at,
    );
  return rowToPost(row as RawPost);
}

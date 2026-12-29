import type { Database } from "bun:sqlite";
import { conversationKey, inThreads, threadsOf } from "../sessions/key.ts";
import type { JobStore } from "./job-store.ts";
import type { Job } from "./job-types.ts";

/**
 * The link a person can follow a job by on the website: what it says to
 * anyone who sees it, whether it was opened, and whether they want any more.
 *
 * A job has one, ever. A link that comes with everything is a link nobody
 * opens, so after a few that were not, none is given until they ask for one or
 * look at a job by themselves.
 */

/** This many in a row not opened, and they stop. */
const UNOPENED = 3;

/** What the preview says. Whoever holds the link can read it. */
export type LinkWords = { title: string; about: string };
export type JobLink = LinkWords & {
  jobId: string;
  /** Whose conversation the job is of. */
  sessionKey: string;
  at: number;
  openedAt: number | null;
};

const COLUMNS = "l.job_id, l.title, l.about, l.at, l.opened_at, j.session_key";
type Row = {
  job_id: string;
  session_key: string;
  title: string;
  about: string;
  at: number;
  opened_at: number | null;
};

export class JobLinks {
  constructor(
    private readonly jobs: JobStore,
    private readonly now: () => number = Date.now,
  ) {}

  private get db(): Database {
    return this.jobs.agents.db;
  }

  /** The link of a job there is. */
  of(jobId: string): JobLink | null {
    const row = this.db
      .query(
        `SELECT ${COLUMNS} FROM job_links l JOIN jobs j ON j.id = l.job_id
         WHERE l.job_id = ?`,
      )
      .get(jobId) as Row | null;
    return row
      ? {
          jobId: row.job_id,
          sessionKey: row.session_key,
          title: row.title,
          about: row.about,
          at: row.at,
          openedAt: row.opened_at,
        }
      : null;
  }

  /** False when the job has one already, which is then left as it was. */
  give(job: Job, { title, about }: LinkWords): boolean {
    const made = this.db
      .query("INSERT OR IGNORE INTO job_links(job_id, title, about, at) VALUES (?,?,?,?)")
      .run(job.id, title, about, this.now());
    return Number(made.changes) > 0;
  }

  /** What it is shown with (job-card.ts). Until there is one, the site's own picture is. */
  setPicture(jobId: string, jpeg: Uint8Array): void {
    this.db.query("UPDATE job_links SET picture = ? WHERE job_id = ?").run(jpeg, jobId);
  }

  picture(jobId: string): Uint8Array | null {
    const row = this.db.query("SELECT picture FROM job_links WHERE job_id = ?").get(jobId);
    return (row as { picture: Uint8Array | null } | null)?.picture ?? null;
  }

  /** Why none is to be given in this conversation without being asked for. */
  whyNot(sessionKey: string): string | null {
    const person = conversationKey(sessionKey);
    const wish = this.db
      .query("SELECT off, since FROM link_wishes WHERE session_key = ?")
      .get(person) as { off: number; since: number } | null;
    if (wish?.off) return "they said they do not want these links";
    const { n } = this.db
      .query(
        `SELECT COUNT(*) AS n FROM job_links l JOIN jobs j ON j.id = l.job_id
         WHERE ${inThreads("j.session_key")} AND l.opened_at IS NULL AND l.at > ?`,
      )
      .get(...threadsOf(person), wish?.since ?? 0) as { n: number };
    return n >= UNOPENED ? `they did not open the last ${n}` : null;
  }

  /** They asked for one, or said they want none. */
  wants(sessionKey: string, wanted: boolean): void {
    this.db
      .query(
        `INSERT INTO link_wishes(session_key, off, since) VALUES (?1, ?2, ?3)
         ON CONFLICT(session_key) DO UPDATE SET off = ?2, since = ?3`,
      )
      .run(conversationKey(sessionKey), wanted ? 0 : 1, this.now());
  }

  /** A person looked at the page of one of their jobs, by its link or not. What they said they want holds. */
  looked(sessionKey: string, jobId: string): void {
    const at = this.now();
    this.db
      .query("UPDATE job_links SET opened_at = ? WHERE job_id = ? AND opened_at IS NULL")
      .run(at, jobId);
    this.db
      .query(
        `INSERT INTO link_wishes(session_key, since) VALUES (?1, ?2)
         ON CONFLICT(session_key) DO UPDATE SET since = ?2`,
      )
      .run(conversationKey(sessionKey), at);
  }
}

/** Where a job is on the site. The page it opens lands on `#job/<id>` (user-web/src/chat/state/place.ts). */
export const jobLinkPath = (jobId: string): string => `/job/${jobId}`;

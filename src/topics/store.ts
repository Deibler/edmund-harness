import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openDb } from "../db/open.ts";
import type { Topic, TopicArea, TopicDetail, TopicState } from "./types.ts";

/**
 * What each conversation has been about, written by `sort.ts`: a topic is a
 * reading of the conversation, so any of it can be made again from the
 * messages.
 */

const topicsDbPath = (dataDir: string): string => join(dataDir, "db", "topics.db");

type TopicRow = {
  id: string;
  title: string;
  summary: string;
  area: TopicArea;
  state: TopicState;
  last_ms: number;
  detail_json: string;
  closed_ms: number | null;
};

export type SortedTopic = Pick<Topic, "title" | "summary" | "area" | "state"> &
  TopicDetail & {
    /** The topic it carries on, or null for a new one. */
    id: string | null;
    spans: Array<[number, number]>;
  };

export class TopicStore {
  private readonly db: Database;

  constructor(dataDir: string) {
    this.db = openDb(topicsDbPath(dataDir));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        area TEXT NOT NULL,
        state TEXT NOT NULL,
        last_ms INTEGER NOT NULL,
        detail_json TEXT NOT NULL,
        closed_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS topics_session_idx ON topics(session_key, last_ms);
      CREATE TABLE IF NOT EXISTS topic_spans (
        topic_id TEXT NOT NULL,
        from_ms INTEGER NOT NULL,
        to_ms INTEGER NOT NULL,
        PRIMARY KEY (topic_id, from_ms)
      );
      CREATE TABLE IF NOT EXISTS topics_sorted (
        session_key TEXT PRIMARY KEY,
        through_ms INTEGER NOT NULL,
        caught_up INTEGER NOT NULL
      );
    `);
    const columns = this.db.query("PRAGMA table_info(topics)").all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "closed_ms")) {
      try {
        this.db.exec("ALTER TABLE topics ADD COLUMN closed_ms INTEGER");
      } catch (err) {
        // Another process opened it at the same moment and was first.
        if (!String(err).includes("duplicate column")) throw err;
      }
    }
  }

  /** Most recently talked about first. */
  list(sessionKey: string, limit: number): Topic[] {
    const rows = this.db
      .query("SELECT * FROM topics WHERE session_key = ? ORDER BY last_ms DESC LIMIT ?")
      .all(sessionKey, limit) as TopicRow[];
    return rows.map((r) => this.read(r));
  }

  get(sessionKey: string, id: string): Topic | null {
    const row = this.db
      .query("SELECT * FROM topics WHERE id = ? AND session_key = ?")
      .get(id, sessionKey) as TopicRow | null;
    return row && this.read(row);
  }

  private read(r: TopicRow): Topic {
    const spans = this.db
      .query("SELECT from_ms, to_ms FROM topic_spans WHERE topic_id = ? ORDER BY from_ms")
      .values(r.id) as Array<[number, number]>;
    const { id, title, summary, area } = r;
    const state = r.closed_ms === null ? r.state : "finished";
    const detail = JSON.parse(r.detail_json) as TopicDetail;
    return { id, title, summary, area, state, lastMs: r.last_ms, spans, ...detail };
  }

  /**
   * The person is done with it, whatever it was waiting for. It stays closed
   * until they talk about it again. What the sorter made of it is kept, so
   * taking it back finds it as it was.
   */
  finish(sessionKey: string, id: string, atMs = Date.now()): boolean {
    const { changes } = this.db
      .query("UPDATE topics SET closed_ms = ? WHERE id = ? AND session_key = ?")
      .run(atMs, id, sessionKey);
    return changes > 0;
  }

  reopen(sessionKey: string, id: string): boolean {
    const { changes } = this.db
      .query(
        `UPDATE topics SET closed_ms = NULL,
           state = CASE WHEN closed_ms IS NULL AND state = 'finished' THEN 'open' ELSE state END
         WHERE id = ? AND session_key = ?`,
      )
      .run(id, sessionKey);
    return changes > 0;
  }

  /** How far a conversation has been sorted, or null when it never was. */
  progress(sessionKey: string): { throughMs: number; caughtUp: boolean } | null {
    const row = this.db
      .query("SELECT through_ms, caught_up FROM topics_sorted WHERE session_key = ?")
      .get(sessionKey) as { through_ms: number; caught_up: number } | null;
    return row && { throughMs: row.through_ms, caughtUp: row.caught_up === 1 };
  }

  /**
   * Keep what one pass found, and how far it read, or neither: a pass that was
   * reading while the conversation was erased is behind the time that left.
   */
  keep(
    sessionKey: string,
    sorted: readonly SortedTopic[],
    read: { throughMs: number; caughtUp: boolean },
  ): void {
    this.db.transaction(() => {
      if ((this.progress(sessionKey)?.throughMs ?? 0) > read.throughMs) return;
      for (const t of sorted) this.put(sessionKey, t);
      this.db
        .query(
          "INSERT OR REPLACE INTO topics_sorted (session_key, through_ms, caught_up) VALUES (?, ?, ?)",
        )
        .run(sessionKey, read.throughMs, read.caughtUp ? 1 : 0);
    })();
  }

  private put(sessionKey: string, t: SortedTopic): void {
    const known = t.id ? this.get(sessionKey, t.id) : null;
    const id = known?.id ?? randomUUID();
    const said = Math.max(0, ...t.spans.map(([, to]) => to));
    const lastMs = Math.max(known?.lastMs ?? 0, said);
    const detail: TopicDetail = { facts: t.facts, day: t.day, next: t.next };
    this.db
      .query(
        `INSERT INTO topics (id, session_key, title, summary, area, state, last_ms, detail_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, summary = excluded.summary,
           area = excluded.area, state = excluded.state, last_ms = excluded.last_ms,
           detail_json = excluded.detail_json,
           closed_ms = CASE WHEN topics.closed_ms < ?9 THEN NULL ELSE topics.closed_ms END`,
      )
      .run(
        id,
        sessionKey,
        t.title,
        t.summary,
        t.area,
        t.state,
        lastMs,
        JSON.stringify(detail),
        said,
      );
    const span = this.db.query(
      "INSERT OR REPLACE INTO topic_spans (topic_id, from_ms, to_ms) VALUES (?, ?, ?)",
    );
    for (const [from, to] of t.spans) span.run(id, from, to);
  }

  /**
   * Returns how many topics there were. It is left as sorted up to now, or the
   * keeper would read the last months of messages and make them all again.
   */
  erase(sessionKey: string): number {
    return this.db.transaction(() => {
      this.db
        .query(
          "DELETE FROM topic_spans WHERE topic_id IN (SELECT id FROM topics WHERE session_key = ?)",
        )
        .run(sessionKey);
      this.keep(sessionKey, [], { throughMs: Date.now(), caughtUp: true });
      return this.db.query("DELETE FROM topics WHERE session_key = ?").run(sessionKey).changes;
    })();
  }

  close(): void {
    this.db.close();
  }
}

import type { Database } from "bun:sqlite";

/**
 * The tasks people start on the website. A task is a window of its own: its
 * messages are kept with everything else said there (`store.ts`), under its
 * own key (`sessions/key.ts`), so nothing that reads the conversation comes
 * across them by accident. This is what else is known of each.
 */

export type StoredTask = {
  id: string;
  title: string;
  /** When the person closed it. Writing in it opens it again. */
  closedMs: number | null;
  /** How far the person has read. */
  seenMs: number;
  /** The last thing said in it. */
  last: { id: number; atMs: number; fromMe: boolean; body: string };
};

type Row = {
  id: string;
  title: string;
  closed_ms: number | null;
  seen_ms: number;
  told_id: number;
  last_id: number;
  last_ms: number;
  last_from_me: number;
  last_body: string;
};

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isTaskId = (id: unknown): id is string => typeof id === "string" && ID.test(id);

const TITLE_CHARS = 60;
/** What it is called by its first message, until it has a name. */
export function firstWords(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= TITLE_CHARS) return line || "New task";
  return `${line.slice(0, TITLE_CHARS).replace(/\s+\S*$/, "")}…`;
}

/** What was said last is read from the messages, so it cannot disagree with them. */
const TASKS = `
  SELECT t.id, t.title, t.closed_ms, t.seen_ms, t.told_id,
    m.id AS last_id, m.at_ms AS last_ms, m.from_me AS last_from_me, m.body AS last_body
  FROM tasks t JOIN messages m ON m.id =
    (SELECT id FROM messages WHERE session_key = t.session_key || '#task:' || t.id
     ORDER BY at_ms DESC, id DESC LIMIT 1)
  WHERE t.session_key = ?`;

const toTask = (r: Row): StoredTask => ({
  id: r.id,
  title: r.title,
  closedMs: r.closed_ms,
  seenMs: r.seen_ms,
  last: { id: r.last_id, atMs: r.last_ms, fromMe: r.last_from_me === 1, body: r.last_body },
});

/** `sessionKey` is always the conversation's. */
export class TaskStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        title TEXT NOT NULL,
        named INTEGER NOT NULL DEFAULT 0,
        closed_ms INTEGER,
        seen_ms INTEGER NOT NULL DEFAULT 0,
        told_id INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS tasks_session_idx ON tasks(session_key);
    `);
  }

  /** A message is being written in it: it begins, or goes on. False when it is someone else's. */
  write(sessionKey: string, id: string, title: string, atMs: number): boolean {
    this.db
      .query(
        `INSERT INTO tasks (id, session_key, title, seen_ms) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET closed_ms = NULL, seen_ms = ?4 WHERE session_key = ?2`,
      )
      .run(id, sessionKey, title, atMs);
    return this.title(sessionKey, id) !== null;
  }

  title(sessionKey: string, id: string): string | null {
    const row = this.db
      .query("SELECT title FROM tasks WHERE session_key = ? AND id = ?")
      .get(sessionKey, id) as { title: string } | null;
    return row?.title ?? null;
  }

  /** The latest talked about first. */
  list(sessionKey: string, limit: number): StoredTask[] {
    const rows = this.db
      .query(`${TASKS} ORDER BY last_ms DESC LIMIT ?`)
      .all(sessionKey, limit) as Row[];
    return rows.map(toTask);
  }

  setClosed(sessionKey: string, id: string, closed: boolean): boolean {
    const { changes } = this.db
      .query("UPDATE tasks SET closed_ms = ? WHERE session_key = ? AND id = ?")
      .run(closed ? Date.now() : null, sessionKey, id);
    return changes > 0;
  }

  /** They have read it up to here. */
  see(sessionKey: string, id: string, atMs = Date.now()): boolean {
    const { changes } = this.db
      .query("UPDATE tasks SET seen_ms = MAX(seen_ms, ?) WHERE session_key = ? AND id = ?")
      .run(atMs, sessionKey, id);
    return changes > 0;
  }

  /** Whether it still goes by its first words. */
  isUnnamed(sessionKey: string, id: string): boolean {
    return (
      this.db
        .query("SELECT 1 FROM tasks WHERE session_key = ? AND id = ? AND named = 0")
        .get(sessionKey, id) !== null
    );
  }

  name(sessionKey: string, id: string, title: string): void {
    this.db
      .query("UPDATE tasks SET title = ?, named = 1 WHERE session_key = ? AND id = ?")
      .run(title, sessionKey, id);
  }

  /** Those with something in them the conversation has not been told of, the latest first. Taken once. */
  takeUntold(sessionKey: string): Array<StoredTask & { toldId: number }> {
    const rows = this.db
      .query(`${TASKS} AND m.id > t.told_id ORDER BY last_ms DESC`)
      .all(sessionKey) as Row[];
    const told = this.db.query("UPDATE tasks SET told_id = ? WHERE id = ?");
    for (const r of rows) told.run(r.last_id, r.id);
    return rows.map((r) => ({ ...toTask(r), toldId: r.told_id }));
  }

  erase(sessionKey: string): void {
    this.db.query("DELETE FROM tasks WHERE session_key = ?").run(sessionKey);
  }
}

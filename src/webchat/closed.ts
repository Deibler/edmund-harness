import type { Database } from "bun:sqlite";

/**
 * What a person has put away on the website: a finished task they are done
 * with, a tile on Home they will not act on. The thing itself is untouched. A
 * topic is not among these: closing one is about the topic, so it is kept with
 * it (`TopicStore.finish`) and holds in Messages too.
 */

/** Of each conversation, the latest: what was closed longer ago is no longer shown anywhere. */
const KEPT = 1_000;

export class ClosedStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS closed (
        session_key TEXT NOT NULL,
        thing TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_key, thing)
      ) WITHOUT ROWID
    `);
  }

  of(sessionKey: string): string[] {
    return this.db
      .query("SELECT thing FROM closed WHERE session_key = ? ORDER BY at_ms, thing")
      .values(sessionKey)
      .map(([thing]) => thing as string);
  }

  close(sessionKey: string, things: readonly string[], atMs = Date.now()): void {
    const put = this.db.query(
      "INSERT OR REPLACE INTO closed (session_key, thing, at_ms) VALUES (?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const thing of things) put.run(sessionKey, thing, atMs);
      this.db
        .query(
          `DELETE FROM closed WHERE session_key = ?1 AND thing NOT IN
             (SELECT thing FROM closed WHERE session_key = ?1 ORDER BY at_ms DESC LIMIT ?2)`,
        )
        .run(sessionKey, KEPT);
    })();
  }

  open(sessionKey: string, things: readonly string[]): void {
    const drop = this.db.query("DELETE FROM closed WHERE session_key = ? AND thing = ?");
    this.db.transaction(() => {
      for (const thing of things) drop.run(sessionKey, thing);
    })();
  }

  erase(sessionKey: string): void {
    this.db.query("DELETE FROM closed WHERE session_key = ?").run(sessionKey);
  }
}

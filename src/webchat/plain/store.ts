import type { Database } from "bun:sqlite";
import type { PlainWords } from "./words.ts";

/** The plain wording of notes and tasks, by conversation. All of it can be made again. */
export class PlainStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plain_words (
        session_key TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        line TEXT NOT NULL,
        PRIMARY KEY (session_key, key)
      ) WITHOUT ROWID
    `);
  }

  of(sessionKey: string): Map<string, PlainWords> {
    const rows = this.db
      .query("SELECT key, title, line FROM plain_words WHERE session_key = ?")
      .all(sessionKey) as Array<PlainWords & { key: string }>;
    return new Map(rows.map(({ key, title, line }) => [key, { title, line }]));
  }

  keep(sessionKey: string, words: ReadonlyArray<PlainWords & { key: string }>): void {
    const put = this.db.query(
      "INSERT OR REPLACE INTO plain_words (session_key, key, title, line) VALUES (?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const { key, title, line } of words) put.run(sessionKey, key, title, line);
    })();
  }

  /** Forget the wording of what is no longer there: a note he took out must not live on here. */
  keepOnly(sessionKey: string, keys: ReadonlySet<string>): void {
    const drop = this.db.query("DELETE FROM plain_words WHERE session_key = ? AND key = ?");
    for (const key of this.of(sessionKey).keys()) if (!keys.has(key)) drop.run(sessionKey, key);
  }

  erase(sessionKey: string): void {
    this.db.query("DELETE FROM plain_words WHERE session_key = ?").run(sessionKey);
  }
}

import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { basename } from "node:path";

/**
 * Where the files Edmund sent through Messages came from.
 *
 * Messages moves a file's data to iCloud a day or two after it was sent and
 * keeps only its name and size: of one conversation's 600 newest files 81
 * were still on this Mac (2026-12-23). The original is usually still where he
 * made it, so the website shows that one instead, as long as it is still the
 * same size and untouched: a file worked on since is not the one that was sent.
 */

const sizeOf = (path: string): number | null => {
  try {
    const s = statSync(path);
    return s.isFile() ? s.size : null;
  } catch {
    return null;
  }
};

export class SentFiles {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sent_files (
        session_key TEXT NOT NULL,
        name TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        path TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_key, name, bytes, path)
      );
    `);
  }

  /** Note a file that was just sent. */
  add(sessionKey: string, path: string, atMs = Date.now()): void {
    const bytes = sizeOf(path);
    if (bytes === null) return;
    this.db
      .query(
        `INSERT INTO sent_files (session_key, name, bytes, path, at_ms) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET at_ms = excluded.at_ms`,
      )
      .run(sessionKey, basename(path), bytes, path, atMs);
  }

  /** Where the original of a file Messages recorded by this name and size may be, the latest first. */
  places(sessionKey: string, name: string, bytes: number): Array<{ path: string; atMs: number }> {
    return this.db
      .query(
        `SELECT path, at_ms AS atMs FROM sent_files WHERE session_key = ? AND name = ? AND bytes = ?
         ORDER BY at_ms DESC`,
      )
      .all(sessionKey, name, bytes) as Array<{ path: string; atMs: number }>;
  }

  erase(sessionKey: string): void {
    this.db.query("DELETE FROM sent_files WHERE session_key = ?").run(sessionKey);
  }
}

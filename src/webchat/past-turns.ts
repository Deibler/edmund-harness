import type { Database } from "bun:sqlite";
import { inThreads, threadsOf } from "../sessions/key.ts";
import type { LiveStep, PastTurn } from "./wire.ts";

/**
 * What Edmund did in each turn that is over, and when. A page opened later
 * puts the steps between the messages where they happened, the same as for
 * whoever was watching: until this was kept, a refresh lost them.
 */

const KEEP_MS = 90 * 24 * 60 * 60_000;

type Row = { id: string; started_ms: number; ended_ms: number; steps_json: string };

export class PastTurns {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS past_turns (
        session_key TEXT NOT NULL,
        id TEXT NOT NULL,
        started_ms INTEGER NOT NULL,
        ended_ms INTEGER NOT NULL,
        steps_json TEXT NOT NULL,
        PRIMARY KEY (session_key, started_ms, id)
      ) WITHOUT ROWID
    `);
  }

  add(sessionKey: string, turn: PastTurn): void {
    const { id, startedMs, endedMs, steps } = turn;
    this.db
      .query("INSERT OR REPLACE INTO past_turns VALUES (?, ?, ?, ?, ?)")
      .run(sessionKey, id, startedMs, endedMs, JSON.stringify(steps));
    this.db
      .query("DELETE FROM past_turns WHERE session_key = ? AND started_ms < ?")
      .run(sessionKey, startedMs - KEEP_MS);
  }

  /** Those with any part between two moments, the oldest first. */
  between(sessionKey: string, fromMs: number, toMs: number): PastTurn[] {
    const rows = this.db
      .query(
        `SELECT id, started_ms, ended_ms, steps_json FROM past_turns
         WHERE session_key = ? AND started_ms <= ? AND ended_ms >= ? ORDER BY started_ms`,
      )
      .all(sessionKey, toMs, fromMs) as Row[];
    return rows.map((r) => ({
      id: r.id,
      startedMs: r.started_ms,
      endedMs: r.ended_ms,
      steps: JSON.parse(r.steps_json) as LiveStep[],
    }));
  }

  erase(sessionKey: string): void {
    this.db
      .query(`DELETE FROM past_turns WHERE ${inThreads("session_key")}`)
      .run(...threadsOf(sessionKey));
  }
}

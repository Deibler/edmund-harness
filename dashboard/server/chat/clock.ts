import type { Database } from "bun:sqlite";
import { safely } from "./safely.ts";

/**
 * Notices that a conversation may have changed.
 *
 * SQLite numbers every change another process commits, and asking for the
 * number costs microseconds, so one timer asks for all open pages at once and
 * nobody reads a message until there is something new. A number is kept for
 * each database: this covers an edit, an unsend and a tapback, which add no
 * message. The number leaves out what this process writes itself, so that is
 * counted beside it.
 */

const EVERY_MS = 400;
/** Looks between two tries for one that cannot be told, at most: 26 s. */
const LONGEST_WAIT = 64;

/** One to tell. `again` is the look at which one that failed is tried again. */
type Listener = { tell: () => void; failed: number; again: number };

export class ChangeClock {
  private readonly listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private seen = "";
  private looks = 0;

  constructor(private readonly databases: readonly Database[]) {}

  onChange(tell: () => void): () => void {
    const listener = { tell, failed: 0, again: 0 };
    this.listeners.add(listener);
    if (!this.timer) {
      this.seen = this.read();
      this.timer = setInterval(() => this.tick(), EVERY_MS);
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0 || !this.timer) return;
      clearInterval(this.timer);
      this.timer = null;
    };
  }

  /** The same for as long as nothing in the databases has changed. */
  read(): string {
    return this.databases
      .flatMap((db) => [
        (db.query("PRAGMA data_version").get() as { data_version: number }).data_version,
        (db.query("SELECT total_changes() AS own").get() as { own: number }).own,
      ])
      .join(":");
  }

  private tick(): void {
    safely("look for changes", () => {
      const now = this.read();
      const changed = now !== this.seen;
      this.seen = now;
      this.looks++;
      for (const listener of this.listeners) {
        if (changed || this.looks === listener.again) this.tell(listener);
      }
    });
  }

  /** One that could not be told is told at the next look, then after 2, 4, 8 … */
  private tell(listener: Listener): void {
    const told = safely("tell a page what changed", listener.tell);
    listener.again = told ? 0 : this.looks + Math.min(2 ** listener.failed, LONGEST_WAIT);
    listener.failed = told ? 0 : listener.failed + 1;
  }
}

/**
 * The slow part of a recall, done while the message is still being held.
 *
 * The daemon waits 1.5 s after a message to see whether its sender is done
 * typing, and only then recalled anything, for another 1.2 s (the median of
 * 2026-12-21 to 25). Most of that is spent on the text alone: its vector and
 * the search for its words. Neither depends on the conversation, so both can
 * start when the message lands. A text that grew meanwhile is another text:
 * what was prepared for the shorter one is left unused.
 */
import type { PreparedQuery } from "./auto-recall.ts";

/** Longer than a message is held; short enough that the word search is as
 *  good as new. */
const KEEP_MS = 60_000;
const MOST = 16;

export class QueryAhead {
  private readonly held = new Map<string, Promise<PreparedQuery | null>>();

  constructor(
    private readonly prepare: (text: string) => Promise<PreparedQuery | null>,
    private readonly keepMs = KEEP_MS,
  ) {}

  start(query: string): void {
    const text = query.trim();
    if (!text || this.held.has(text)) return;
    // One that failed is worth nothing, and the recall itself tries again.
    const work = this.prepare(text).catch(() => null);
    this.held.set(text, work);
    if (this.held.size > MOST) this.held.delete(this.held.keys().next().value!);
    const timer = setTimeout(() => {
      if (this.held.get(text) === work) this.held.delete(text);
    }, this.keepMs);
    timer.unref?.();
  }

  /** What was prepared for exactly this text, or null. */
  async take(query: string): Promise<PreparedQuery | null> {
    return (await this.held.get(query.trim())) ?? null;
  }
}

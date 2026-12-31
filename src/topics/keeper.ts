import { ChatDb } from "../imessage/db.ts";
import { getMessagesBefore } from "../imessage/history.ts";
import type { HistoryLine } from "../imessage/types.ts";
import { log } from "../util/log.ts";
import { matchNamed } from "../util/name-match.ts";
import { SORT_PROMPT, SORT_SCHEMA, readSorted, sortInput } from "./sort.ts";
import type { TopicStore } from "./store.ts";

/**
 * Keeps each conversation's topics up to date. It reads what was said since
 * it last looked, once the talk has gone quiet, so a busy hour costs one
 * small call and not one a message. The first time, it reads back through the last few months.
 */

/** Quiet this long, and the talk is over for now. */
const QUIET_MS = 10 * 60_000;
/** Talk that never pauses is still sorted this often. */
const AT_LEAST_EVERY_MS = 45 * 60_000;
const RETRY_MS = 30 * 60_000;
/** Opening the page again and again looks no more often than this. */
const LOOK_EVERY_MS = 30_000;
/** How far back the first reading goes, whichever is less. */
const FIRST_DAYS = 90;
const FIRST_MESSAGES = 1_500;
const AT_ONCE = 120;
/** Topics the model is shown to choose from: the ones last talked about, and any older one the messages name. */
const KNOWN = 25;
const ALL = 500;

export type AskSorter = (request: {
  sessionKey: string;
  system: string;
  input: string;
  schema: object;
}) => Promise<string | null>;

export type TopicKeeperOptions = {
  store: TopicStore;
  chatDb: ChatDb;
  chatGuids: (sessionKey: string) => string[];
  /** Whether topics are kept of this conversation. */
  keeps: (sessionKey: string) => boolean;
  ask: AskSorter;
  now?: () => number;
};

export class TopicKeeper {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** When what is waiting to be sorted began to wait. */
  private readonly waitingSince = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly lookedAt = new Map<string, number>();
  /** The newest thing said in each conversation when all of it had been sorted. */
  private readonly sortedTo = new Map<string, number>();
  private readonly now: () => number;
  private closed = false;
  /** One conversation at a time: this machine is also running Edmund. */
  private line: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: TopicKeeperOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Something was said. Sorted once it has been quiet for a while. */
  said(sessionKey: string): void {
    if (!this.opts.keeps(sessionKey)) return;
    const since = this.waitingSince.get(sessionKey) ?? this.now();
    this.waitingSince.set(sessionKey, since);
    const latest = since + AT_LEAST_EVERY_MS - this.now();
    this.schedule(sessionKey, Math.max(0, Math.min(QUIET_MS, latest)));
  }

  /** Someone is about to look: what has piled up is sorted now. */
  opened(sessionKey: string): void {
    if (!this.opts.keeps(sessionKey)) return;
    const nextLook = (this.lookedAt.get(sessionKey) ?? 0) + LOOK_EVERY_MS;
    this.schedule(sessionKey, Math.max(0, nextLook - this.now()));
  }

  private schedule(sessionKey: string, inMs: number): void {
    if (this.closed) return;
    clearTimeout(this.timers.get(sessionKey));
    const timer = setTimeout(() => void this.run(sessionKey), inMs);
    timer.unref?.();
    this.timers.set(sessionKey, timer);
  }

  private async run(sessionKey: string): Promise<void> {
    this.timers.delete(sessionKey);
    if (this.running.has(sessionKey)) return;
    this.running.add(sessionKey);
    this.lookedAt.set(sessionKey, this.now());
    this.waitingSince.delete(sessionKey);
    try {
      const turn = this.line.then(() => this.catchUp(sessionKey));
      this.line = turn.catch(() => {});
      if (!(await turn)) this.schedule(sessionKey, RETRY_MS);
    } catch (err) {
      log.warn("topics", "sorting topics failed", { err: (err as Error).message });
    } finally {
      this.running.delete(sessionKey);
    }
  }

  /** Sort everything not yet sorted, a part at a time. False when it could not be finished. */
  async catchUp(sessionKey: string): Promise<boolean> {
    const newest = this.newest(sessionKey);
    if (newest === this.sortedTo.get(sessionKey)) return true;
    const unread = this.unread(sessionKey);
    for (let at = 0; at < unread.length && !this.closed; at += AT_ONCE) {
      const part = unread.slice(at, at + AT_ONCE);
      const caughtUp = at + AT_ONCE >= unread.length;
      if (!(await this.sortPart(sessionKey, part, caughtUp))) return false;
    }
    if (unread.length === 0 && !this.opts.store.progress(sessionKey)?.caughtUp) {
      this.opts.store.keep(sessionKey, [], { throughMs: this.now(), caughtUp: true });
    }
    if (!this.closed) this.sortedTo.set(sessionKey, newest);
    return true;
  }

  /**
   * When the last thing was said. An index answers it in microseconds, where
   * reading back to find that nothing is new held the daemon for 31 ms.
   */
  private newest(sessionKey: string): number {
    const { chatDb, chatGuids } = this.opts;
    const last = chatGuids(sessionKey).map((guid) => {
      const text = chatDb
        .query<{ ns: number | null }>(
          `SELECT MAX(cmj.message_date) AS ns
           FROM chat c JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID WHERE c.guid = ?`,
        )
        .get(guid);
      const [written] = chatDb.side?.before(guid, this.now() + 1, 1) ?? [];
      return Math.max(ChatDb.appleNsToUnixMs(text?.ns ?? 0), written?.timestampMs ?? 0);
    });
    return Math.max(0, ...last);
  }

  private unread(sessionKey: string): HistoryLine[] {
    const from =
      this.opts.store.progress(sessionKey)?.throughMs ?? this.now() - FIRST_DAYS * 86_400_000;
    const lines = new Map<string, HistoryLine>();
    for (const guid of this.opts.chatGuids(sessionKey)) {
      const recent = getMessagesBefore(this.opts.chatDb, guid, this.now() + 1, FIRST_MESSAGES);
      for (const l of recent) {
        if (l.timestampMs > from && l.text && !l.isTapback) {
          lines.set(l.msgGuid ?? `${l.rowId}`, l);
        }
      }
    }
    return [...lines.values()].sort((a, b) => a.timestampMs - b.timestampMs).slice(-FIRST_MESSAGES);
  }

  private async sortPart(
    sessionKey: string,
    part: HistoryLine[],
    caughtUp: boolean,
  ): Promise<boolean> {
    const { store, ask } = this.opts;
    const topics = store.list(sessionKey, ALL);
    const older = matchNamed(
      topics.slice(KNOWN),
      (t) => t.title,
      part.map((l) => l.text).join("\n"),
    );
    const known = [...topics.slice(0, KNOWN), ...older];
    const answer = await ask({
      sessionKey,
      system: SORT_PROMPT,
      input: sortInput(known, part),
      schema: SORT_SCHEMA,
    });
    const sorted = answer === null ? null : readSorted(answer, known, part);
    if (!sorted) {
      log.warn("topics", "topics were not sorted", { messages: part.length });
      return false;
    }
    store.keep(sessionKey, sorted, { throughMs: part.at(-1)!.timestampMs, caughtUp });
    log.info("topics", "topics sorted", { messages: part.length, touched: sorted.length });
    return true;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

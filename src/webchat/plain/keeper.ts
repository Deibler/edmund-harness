import { every } from "../../util/every.ts";
import { log } from "../../util/log.ts";
import type { PlainStore } from "./store.ts";
import { type AskPlain, PLAIN_PROMPT, type PlainItem, plainInput, readPlain } from "./words.ts";

/**
 * Keeps the plain wording up to date for whoever has the website open, and for
 * nobody else. Each note and each task is worded once, so after the first time
 * a visit costs a call only when something is new.
 */

/** Items in a call: few, so that the first words are there soon. */
const AT_ONCE = 15;
/** Calls side by side. The first visit of someone with a long history is some twenty of them. */
const SIDE_BY_SIDE = 3;
/** While the page stays open, new notes and finished tasks are looked for this often. */
const LOOK_EVERY_MS = 2 * 60_000;
/** After a call that brought nothing, that conversation waits this long. */
const REST_MS = 30 * 60_000;

export type PlainKeeperOptions = {
  store: PlainStore;
  /** Everything of a conversation's that is shown in plain words. */
  items: (sessionKey: string) => PlainItem[];
  ask: AskPlain;
  now?: () => number;
};

export class PlainKeeper {
  /** How many pages have each conversation open. */
  private readonly open = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly restUntil = new Map<string, number>();
  private readonly now: () => number;
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly opts: PlainKeeperOptions) {
    this.now = opts.now ?? Date.now;
    this.timer = every(LOOK_EVERY_MS, "put replies in plain words", () =>
      Promise.all([...this.open.keys()].map((key) => this.catchUp(key))),
    );
    this.timer.unref?.();
  }

  /** Someone is looking. Returns what to call when they have left. */
  opened(sessionKey: string): () => void {
    this.open.set(sessionKey, (this.open.get(sessionKey) ?? 0) + 1);
    void this.catchUp(sessionKey);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const others = (this.open.get(sessionKey) ?? 1) - 1;
      if (others > 0) this.open.set(sessionKey, others);
      else this.open.delete(sessionKey);
    };
  }

  /** Word everything that has no plain words yet. */
  async catchUp(sessionKey: string): Promise<void> {
    if (this.running.has(sessionKey) || this.now() < (this.restUntil.get(sessionKey) ?? 0)) return;
    this.running.add(sessionKey);
    try {
      const { store, items } = this.opts;
      const all = items(sessionKey);
      store.keepOnly(sessionKey, new Set(all.map((i) => i.key)));
      const known = store.of(sessionKey);
      const missing = all.filter((i) => !known.has(i.key));
      let whole = true;
      const next = async (): Promise<void> => {
        while (missing.length > 0 && whole && !this.closed) {
          if (!(await this.word(sessionKey, missing.splice(0, AT_ONCE)))) whole = false;
        }
      };
      await Promise.all(Array.from({ length: SIDE_BY_SIDE }, next));
      if (!whole) this.restUntil.set(sessionKey, this.now() + REST_MS);
    } catch (err) {
      this.restUntil.set(sessionKey, this.now() + REST_MS);
      log.warn("webchat", "plain words failed", { err: (err as Error).message });
    } finally {
      this.running.delete(sessionKey);
    }
  }

  private async word(sessionKey: string, items: PlainItem[]): Promise<boolean> {
    const input = plainInput(items);
    const answer = await this.opts.ask({ sessionKey, system: PLAIN_PROMPT, input });
    const words = answer === null ? [] : readPlain(answer, items);
    if (this.closed) return false;
    this.opts.store.keep(sessionKey, words);
    log.info("webchat", "plain words written", { asked: items.length, written: words.length });
    // One it left out would be asked for again at every look: rest instead.
    return words.length === items.length;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
  }
}

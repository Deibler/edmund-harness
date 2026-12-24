import { conversationKey, taskOf } from "../sessions/key.ts";
import { plainStep } from "./step-words.ts";
import type { LiveEvent, LivePhase, LiveTurn, Medium, PastTurn } from "./wire.ts";

/**
 * What is happening in each conversation right now, for whoever has it open.
 * Its tasks are part of it: whoever follows a conversation hears of every turn
 * in it, each said to be in the task it is in.
 *
 * Holds the running turn of every conversation, so a page opened in the middle
 * of one starts from where it is. Text is passed on in small batches: a frame
 * for every token would be more than a screen can draw.
 */

const FLUSH_MS = 50;
/** Looked at again with what is new: a secret may have begun in what was already looked at. */
const OVERLAP_CHARS = 8_192;
/** Steps kept for one turn; the oldest go first. */
const MAX_STEPS = 60;

type Listener = (event: LiveEvent) => void;

export type LiveHubOptions = {
  /**
   * The part of an unfinished reply that may be shown, or null for none of it.
   * The finished reply is checked before it is delivered; what is shown while
   * it is written has to pass the same check first. `unchecked` is the end of
   * it that no earlier call was given whole.
   */
  presentable: (sessionKey: string, text: string, unchecked: string) => string | null;
  /** A turn is over. */
  ended?: (sessionKey: string, turn: PastTurn) => void;
};

function inThread(key: string, event: LiveEvent): LiveEvent {
  const task = taskOf(key);
  return task === null ? event : { ...event, task };
}

type Running = {
  shown: LiveTurn;
  /** Everything written so far, shown or not. */
  raw: string;
  /** How much of it is finished words, and how much has been checked. */
  wordsEnd: number;
  checked: number;
  /** Nobody is waiting for these words, and he may yet decide to send none. */
  stepsOnly: boolean;
  /** Something in it must not be shown, so none of the rest is either. */
  withheld: boolean;
  failed: boolean;
};

/** Where the last space in it ends, or 0. */
function lastBreak(text: string): number {
  let end = text.length;
  while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
  return end;
}

export class LiveHub {
  private readonly turns = new Map<string, Running>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly flushes = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly opts: LiveHubOptions) {}

  start(sessionKey: string, id: string, replyTo: Medium, stepsOnly = false): void {
    const shown: LiveTurn = {
      id,
      startedMs: Date.now(),
      replyTo,
      phase: "thinking",
      steps: [],
      text: "",
    };
    const words = { raw: "", wordsEnd: 0, checked: 0, withheld: false };
    this.turns.set(sessionKey, { shown, ...words, stepsOnly, failed: false });
    this.emitTurn(sessionKey);
  }

  /** The turn's reply now belongs somewhere else: a text joined it. */
  redirect(sessionKey: string, replyTo: Medium): void {
    const turn = this.turns.get(sessionKey)?.shown;
    if (!turn || turn.replyTo === replyTo) return;
    turn.replyTo = replyTo;
    turn.text = "";
    this.emitTurn(sessionKey);
  }

  activity(sessionKey: string, phase: LivePhase, detail?: string): void {
    const turn = this.turns.get(sessionKey)?.shown;
    if (!turn) return;
    const label = phase === "working" ? plainStep(detail ?? "working on it") : null;
    const open = turn.steps.at(-1);
    const running = open?.endedMs === null ? open : undefined;
    if (turn.phase === phase && running?.label === (label ?? undefined)) return;
    const now = Date.now();
    // What was being written is complete once something else begins.
    if (turn.phase === "responding" && phase !== "responding") this.flush(sessionKey, true);
    if (running) running.endedMs = now;
    if (label) {
      turn.steps.push({ label, startedMs: now, endedMs: null });
      if (turn.steps.length > MAX_STEPS) turn.steps.shift();
    }
    turn.phase = phase;
    this.emitTurn(sessionKey);
  }

  text(sessionKey: string, delta: string): void {
    const turn = this.turns.get(sessionKey);
    if (!turn || turn.stepsOnly) return;
    const end = lastBreak(delta);
    if (end > 0) turn.wordsEnd = turn.raw.length + end;
    turn.raw += delta;
    if (turn.shown.replyTo !== "website" || turn.withheld || this.flushes.has(sessionKey)) return;
    this.flushes.set(
      sessionKey,
      setTimeout(() => this.flush(sessionKey), FLUSH_MS),
    );
  }

  /** The next words are a new message: the last one was sent, or is written again. */
  clear(sessionKey: string): void {
    const turn = this.turns.get(sessionKey);
    if (!turn) return;
    this.cancelFlush(sessionKey);
    Object.assign(turn, { raw: "", wordsEnd: 0, checked: 0, withheld: false });
    this.show(sessionKey, turn.shown, "");
  }

  failed(sessionKey: string): void {
    const turn = this.turns.get(sessionKey);
    if (turn) turn.failed = true;
  }

  end(sessionKey: string): void {
    const turn = this.turns.get(sessionKey);
    if (!turn) return;
    this.turns.delete(sessionKey);
    this.cancelFlush(sessionKey);
    const { id, startedMs, steps } = turn.shown;
    const endedMs = Date.now();
    const ended = {
      id,
      startedMs,
      endedMs,
      steps: steps.map((s) => ({ ...s, endedMs: s.endedMs ?? endedMs })),
    };
    this.opts.ended?.(sessionKey, ended);
    const failed = turn.failed ? { failed: true } : {};
    this.emit(sessionKey, { type: "turn", turn: null, ended, ...failed });
  }

  /** Whether anyone has the conversation open. */
  isOpen(sessionKey: string): boolean {
    return (this.listeners.get(conversationKey(sessionKey))?.size ?? 0) > 0;
  }

  /** Every thread with a turn running. */
  running(): string[] {
    return [...this.turns.keys()];
  }

  /** Follow a conversation, starting with the turns that are running in it. */
  follow(sessionKey: string, listener: Listener): () => void {
    const set = this.listeners.get(sessionKey) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(sessionKey, set);
    const tasks = this.running().filter(
      (key) => key !== sessionKey && conversationKey(key) === sessionKey,
    );
    for (const key of [sessionKey, ...tasks]) {
      listener(inThread(key, { type: "turn", turn: this.snapshot(key) }));
    }
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(sessionKey) === set) {
        this.listeners.delete(sessionKey);
      }
    };
  }

  private snapshot(sessionKey: string): LiveTurn | null {
    const turn = this.turns.get(sessionKey)?.shown;
    return turn ? { ...turn, steps: turn.steps.map((s) => ({ ...s })) } : null;
  }

  private flush(sessionKey: string, complete = false): void {
    this.cancelFlush(sessionKey);
    const turn = this.turns.get(sessionKey);
    if (!turn || turn.shown.replyTo !== "website" || turn.withheld) return;
    // Up to the last finished word: a secret, or a word meant for the harness,
    // is only recognisable whole.
    const whole = complete ? turn.raw : turn.raw.slice(0, turn.wordsEnd);
    if (!whole) return;
    const unchecked = whole.slice(Math.max(0, turn.checked - OVERLAP_CHARS));
    const next = this.opts.presentable(sessionKey, whole, unchecked);
    turn.checked = whole.length;
    turn.withheld = next === null;
    this.show(sessionKey, turn.shown, next ?? "");
  }

  /** Bring what is on screen to `next`, sending only what differs. */
  private show(sessionKey: string, turn: LiveTurn, next: string): void {
    if (next === turn.text) return;
    let from = 0;
    const max = Math.min(next.length, turn.text.length);
    while (from < max && next[from] === turn.text[from]) from++;
    turn.text = next;
    this.emit(sessionKey, { type: "text", id: turn.id, from, text: next.slice(from) });
  }

  private cancelFlush(sessionKey: string): void {
    clearTimeout(this.flushes.get(sessionKey));
    this.flushes.delete(sessionKey);
  }

  private emitTurn(sessionKey: string): void {
    if (this.isOpen(sessionKey)) {
      this.emit(sessionKey, { type: "turn", turn: this.snapshot(sessionKey) });
    }
  }

  private emit(sessionKey: string, event: LiveEvent): void {
    for (const listener of this.listeners.get(conversationKey(sessionKey)) ?? []) {
      try {
        listener(inThread(sessionKey, event));
      } catch {
        // A page that went away is unfollowed by its own connection closing.
      }
    }
  }
}

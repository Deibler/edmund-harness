import { randomUUID } from "node:crypto";
import type { Feed } from "./feed.ts";
import { HAND_IN_PROMPT } from "./helper-prompt.ts";

/** A CLI that ended its turn and has not taken what was written to it by then
 *  never will. */
const NOT_TAKEN_MS = 60_000;

/**
 * What a running Claude helper is sent, and what it has taken.
 *
 * Its input stays open (stream-json), so a post in its channel is written to
 * it while it works and joins its conversation at the next step. The CLI
 * repeats each message back as it takes it, and that is when it counts as
 * read. Measured on CLI 2.1.358: one written during a 6 s command joined right
 * after that command's result; an interrupt stopped a 40 s command inside a
 * second, and what was written after it ran next.
 */
export class LiveInput {
  /** Written and not taken yet: each message's id, and how far it reads. */
  private out = new Map<string, number>();
  private wroteTo = 0;
  private asked = false;
  private closed = false;
  /** When it went quiet with a message still not taken. */
  private quietSince = 0;

  constructor(
    private write: (line: string) => void,
    private close: () => void,
    private feed: Feed | null,
    /** Whether the helper has handed its work in. */
    private handedIn: () => boolean,
    private note: (what: string) => void = () => {},
  ) {}

  send(text: string, upTo = 0): void {
    const uuid = randomUUID();
    this.out.set(uuid, upTo);
    this.wroteTo = Math.max(this.wroteTo, upTo);
    this.write(
      `${JSON.stringify({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text }] } })}\n`,
    );
  }

  /** Pass on what is new in the channel. An urgent post stops the step it is in. */
  poll(now = Date.now()): boolean {
    if (this.closed) return false;
    if (this.quietSince > 0 && now - this.quietSince > NOT_TAKEN_MS) {
      this.note("a message was never taken; letting it go");
      this.end();
      return false;
    }
    if (!this.feed) return false;
    // One that has handed its work in is not kept going by the others' talk.
    const unread = this.feed.next({ after: this.wroteTo, onlyMine: this.handedIn() });
    if (!unread) return false;
    if (unread.urgent) {
      this.write(
        `${JSON.stringify({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } })}\n`,
      );
    }
    this.note(`${unread.count} post(s) passed on${unread.urgent ? ", interrupting" : ""}`);
    this.send(unread.text, unread.upTo);
    return true;
  }

  /** The CLI repeated a message back: the helper has it. */
  taken(uuid: string): void {
    const upTo = this.out.get(uuid);
    if (upTo === undefined) return;
    this.quietSince = 0;
    this.out.delete(uuid);
    if (upTo > 0) this.feed?.seen(upTo);
  }

  /**
   * The CLI finished a turn. It is let go when nothing is waiting for it and
   * its work is handed in; one that has not is asked once.
   */
  turnEnded(failed: boolean): void {
    if (this.closed) return;
    if (this.out.size > 0) {
      this.quietSince = Date.now();
      return;
    }
    if (this.poll()) return;
    if (!failed && !this.handedIn() && !this.asked) {
      this.asked = true;
      this.note("stopped without handing its work in; asked once");
      this.send(HAND_IN_PROMPT);
      return;
    }
    this.end();
  }

  private end(): void {
    this.closed = true;
    this.close();
  }
}

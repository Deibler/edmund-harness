import type { ChangeClock } from "./clock.ts";
import type { Conversation } from "./conversation.ts";
import type { Timeline } from "./timeline.ts";
import type { ChatMessage } from "./types.ts";

/** Messages watched for changes: edits, unsends and tapbacks land on recent ones. */
export const WATCHED = 50;
/** One person's, over all their browsers. */
const AT_ONCE = 24;

/** The latest messages, and each one written out, to see which of them changed. */
export type Reading = { messages: ChatMessage[]; written: ReadonlyMap<string, string> };
type Person = { pages: number; read?: { at: string; reading: Reading } };

/**
 * The pages each person has open, and what those pages watch. A change is read
 * once for all of a person's pages: every open page used to read the same
 * fifty messages again whenever anybody sent a text.
 */
export class OpenPages {
  private readonly people = new Map<string, Person>();

  constructor(
    private readonly timeline: Timeline,
    private readonly clock: ChangeClock,
  ) {}

  isFull(sessionKey: string): boolean {
    return (this.people.get(sessionKey)?.pages ?? 0) >= AT_ONCE;
  }

  /** Count one more. What it returns takes it off again, and is called once. */
  enter(sessionKey: string): () => void {
    const person = this.people.get(sessionKey) ?? { pages: 0 };
    person.pages++;
    this.people.set(sessionKey, person);
    return () => {
      if (--person.pages === 0) this.people.delete(sessionKey);
    };
  }

  latest(of: Conversation): Reading {
    const person = this.people.get(of.sessionKey);
    const at = this.clock.read();
    if (person?.read?.at === at) return person.read.reading;
    const messages = this.timeline.latest(of, WATCHED);
    const written = new Map(messages.map((m) => [m.id, JSON.stringify(m)]));
    if (person) person.read = { at, reading: { messages, written } };
    return { messages, written };
  }
}

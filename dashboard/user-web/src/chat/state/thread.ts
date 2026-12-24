import type {
  About,
  ChatFile,
  ChatMessage,
  ChatPage,
  LiveEvent,
  LiveTurn,
  PastTurn,
} from "@api/chat/types";

/**
 * One conversation as the browser holds it, and what each event does to it.
 * Plain functions of the state, so the rules can be tested without a page.
 */

/** Written here and not yet known to have arrived. */
export type Pending = {
  clientId: string;
  atMs: number;
  text: string;
  files: Array<{ id: string; file: ChatFile }>;
  about: About | null;
  /** The task it was written in; null for the conversation. */
  task: string | null;
  /** `waiting`: Edmund was not there; it goes again when he is. */
  state: "sending" | "waiting" | "failed";
  error: string | null;
};

export type Thread = {
  /** What the server has of it has been read. */
  read: boolean;
  messages: ChatMessage[];
  before: number | null;
  pending: Pending[];
  turn: LiveTurn | null;
  /** The part of the turn's text that has already arrived as a message. */
  settled: string;
  /** The turns that are over, the oldest first (order.ts puts their steps in place). */
  turns: PastTurn[];
  /** The last turn ended without an answer. */
  failed: boolean;
};

export const EMPTY: Thread = {
  read: false,
  messages: [],
  before: null,
  pending: [],
  turn: null,
  settled: "",
  turns: [],
  failed: false,
};

const inOrder = (a: ChatMessage, b: ChatMessage) => a.atMs - b.atMs;

/** Put new and changed messages in their places, and take away any that were unsent. */
export function withMessages(t: Thread, incoming: ChatMessage[], gone: string[] = []): Thread {
  if (incoming.length === 0 && gone.length === 0) return t;
  const removed = new Set(gone);
  const byId = new Map(t.messages.filter((m) => !removed.has(m.id)).map((m) => [m.id, m]));
  const fresh = incoming.filter((m) => !byId.has(m.id));
  for (const m of incoming) byId.set(m.id, m);
  const landed = new Set(incoming.map((m) => m.clientId));
  const answers = fresh.filter((m) => m.from === "edmund");
  const onSite = answers.some((m) => m.medium === "website");
  return {
    ...t,
    messages: [...byId.values()].sort(inOrder),
    pending: t.pending.filter((p) => !landed.has(p.clientId)),
    // The words being written are now a message; showing both would double them.
    settled: onSite && t.turn ? t.turn.text : t.settled,
  };
}

function withTurns(t: Thread, turns: readonly PastTurn[]): Thread {
  const known = new Set(t.turns.map((p) => p.id));
  const fresh = turns.filter((p) => !known.has(p.id));
  if (fresh.length === 0) return t;
  return { ...t, turns: [...t.turns, ...fresh].sort((a, b) => a.startedMs - b.startedMs) };
}

/** The latest page, after connecting. Joins on when it overlaps, and starts over when time was lost. */
export function withLatestPage(t: Thread, page: ChatPage): Thread {
  const oldest = page.messages[0]?.atMs ?? 0;
  const newest = t.messages.at(-1)?.atMs ?? 0;
  if (t.messages.length > 0 && newest >= oldest) {
    const now = new Set(page.messages.map((m) => m.id));
    const gone = t.messages.filter((m) => m.atMs > oldest && !now.has(m.id)).map((m) => m.id);
    return withTurns(withMessages({ ...t, read: true }, page.messages, gone), page.turns);
  }
  const fresh = withMessages({ ...t, messages: [], turns: [] }, page.messages);
  return { ...withTurns(fresh, page.turns), read: true, before: page.before };
}

export function withOlderPage(t: Thread, page: ChatPage): Thread {
  return { ...withTurns(withMessages(t, page.messages), page.turns), before: page.before };
}

export function withLive(t: Thread, event: LiveEvent): Thread {
  if (event.type === "text") {
    if (t.turn?.id !== event.id) return t;
    const text = t.turn.text.slice(0, event.from) + event.text;
    return {
      ...t,
      turn: { ...t.turn, text },
      settled: text.startsWith(t.settled) ? t.settled : "",
    };
  }
  if (event.turn) {
    const same = t.turn?.id === event.turn.id;
    return {
      ...t,
      turn: event.turn,
      failed: false,
      ...(same ? {} : { settled: "" }),
    };
  }
  if (!t.turn) return event.failed ? { ...t, failed: true } : t;
  const over = event.ended?.steps.length ? withTurns(t, [event.ended]) : t;
  return { ...over, turn: null, settled: "", failed: event.failed === true };
}

/** The part of the running reply that is not yet a message. */
export function writing(t: Thread): string {
  return t.turn && t.turn.text !== t.settled ? t.turn.text : "";
}

export function withPending(t: Thread, change: (p: Pending[]) => Pending[]): Thread {
  return { ...t, pending: change(t.pending) };
}

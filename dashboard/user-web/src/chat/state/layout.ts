import type { ChatMessage, LiveTurn, PastTurn, Topic, WorkItem } from "@api/chat/types";
import { type Placed, placeWork } from "./order";
import type { Pending } from "./thread";

/** How a conversation is laid out: what stands above, beside and between its messages. */

const GAP_MS = 60 * 60_000;
const RUN_MS = 5 * 60_000;
/** A reply this soon after a task began is the one that tells of it. */
const TOLD_MS = 10 * 60_000;

export type Row = Placed & {
  message: ChatMessage;
  /** A time and place is written above it: a while passed, or it moved between Messages and here. */
  heading: boolean;
  /** It was said somewhere else than what is above it. */
  moved: boolean;
  /** Follows closely on the same person's last message. */
  joined: boolean;
  /** The last of its run, where the time and the buttons go. */
  last: boolean;
  /** What the talk that begins here was about, when most of it was about one thing. */
  topic: Topic | null;
  /** Tasks begun at this point of the talk. */
  tasks: WorkItem[];
  /** Set while it is still on its way. */
  pending?: Pending;
};

/** A message on its way, as it will look once it has arrived. */
const asMessage = (p: Pending): ChatMessage => ({
  id: p.clientId,
  clientId: p.clientId,
  atMs: p.atMs,
  from: "you",
  text: p.text,
  format: "plain",
  medium: "website",
  files: p.files.map((f) => f.file),
  reactions: [],
  replyTo: null,
  about: p.about,
});

type Laid = {
  pending?: Pending[];
  topics?: Topic[];
  work?: WorkItem[];
  turns?: PastTurn[];
  turn?: LiveTurn | null;
};

/**
 * Everything written so far, in rows. What is on its way is laid out with the
 * rest, so nothing moves when it arrives.
 */
export function rowsOf(
  arrived: ChatMessage[],
  { pending = [], topics = [], work = [], turns = [], turn = null }: Laid = {},
): Row[] {
  const messages = [...arrived, ...pending.map(asMessage)];
  const headed = messages.map((m, i) => {
    const prev = messages[i - 1];
    return (
      !prev ||
      m.atMs - prev.atMs > GAP_MS ||
      m.medium !== prev.medium ||
      new Date(m.atMs).toDateString() !== new Date(prev.atMs).toDateString()
    );
  });
  const placed = placeWork(arrived, turns, turn);
  const joined = messages.map((m, i) => {
    const prev = messages[i - 1];
    // Under the steps that led to it, a message begins something new.
    if (headed[i] || placed.get(i)?.above || placed.get(i - 1)?.below) return false;
    return prev?.from === m.from && m.atMs - prev.atMs < RUN_MS;
  });
  const named = sittingTopics(messages, topicFinder(topics));
  const tasks = tasksAfter(messages, work);
  return messages.map((message, i) => ({
    ...placed.get(i),
    message,
    heading: headed[i]!,
    moved: message.medium !== messages[i - 1]?.medium,
    joined: joined[i]!,
    last: !joined[i + 1],
    topic: named.get(i) ?? null,
    tasks: tasks[i]!,
    pending: pending[i - arrived.length],
  }));
}

/** Fewer than this about one thing is a remark, not a talk about it. */
const FEW = 3;

/**
 * What each sitting was about, by the message it began with. Named once, over
 * its beginning, and only when at least half of it was about one thing: people
 * go back and forth between matters, and a name at every turn of the talk is
 * noise. The sitting still going on has no name, since that could yet change,
 * nor has the first one shown, which may have begun further back.
 */
function sittingTopics(
  messages: ChatMessage[],
  topicAt: (m: ChatMessage) => Topic | null,
): Map<number, Topic> {
  const starts = messages.flatMap((m, i) =>
    i > 0 && m.atMs - messages[i - 1]!.atMs > GAP_MS ? [i] : [],
  );
  const named = new Map<number, Topic>();
  let before: Topic | undefined;
  for (const [n, start] of starts.slice(0, -1).entries()) {
    const said = messages.slice(start, starts[n + 1]);
    const counts = new Map<Topic, number>();
    for (const m of said) {
      const topic = topicAt(m);
      if (topic) counts.set(topic, (counts.get(topic) ?? 0) + 1);
    }
    const [topic, count = 0] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
    if (!topic || count < FEW || count * 2 < said.length || topic.id === before?.id) continue;
    named.set(start, topic);
    before = topic;
  }
  return named;
}

/** The topic a message belongs to: the closest fit, when more than one covers its moment. */
function topicFinder(topics: Topic[]): (m: ChatMessage) => Topic | null {
  const spans = topics
    .flatMap((topic) => topic.spans.map(([from, to]) => ({ topic, from, to })))
    .sort((a, b) => a.to - a.from - (b.to - b.from));
  return ({ atMs, about }) =>
    (about?.kind === "topic" && topics.find((t) => t.id === about.id)) ||
    (spans.find((s) => s.from <= atMs && atMs <= s.to)?.topic ?? null);
}

/** The reply that tells of work begun then: Edmund's next message, when it follows soon. */
const tellsOf = (startedMs: number, next: ChatMessage | undefined): boolean =>
  next?.from === "edmund" && next.atMs - startedMs < TOLD_MS;

/** Everyone on a job is one thing that was begun; anything else is by itself. */
function begun(work: WorkItem[]): WorkItem[][] {
  const by = new Map<string, WorkItem[]>();
  for (const w of [...work].sort((a, b) => a.startedMs - b.startedMs)) {
    const id = w.team?.title ? w.team.id : w.id;
    by.set(id, [...(by.get(id) ?? []), w]);
  }
  return [...by.values()];
}

/**
 * Tasks by the message they stand under: the one that tells of them, or else
 * the last before they began. Those from before the first are not shown yet.
 * One that is going on is shown once he has told of it: until then it would
 * stand under what they said, and move as his answer came. A job goes on for as
 * long as anyone on it does, and stands in one place with all of them.
 */
function tasksAfter(messages: ChatMessage[], work: WorkItem[]): WorkItem[][] {
  const out: WorkItem[][] = messages.map(() => []);
  for (const items of begun(work)) {
    const { startedMs } = items[0]!;
    const before = messages.findLastIndex((m) => m.atMs <= startedMs);
    if (before < 0) continue;
    const told = tellsOf(startedMs, messages[before + 1]);
    if (!told && items.some((w) => w.endedMs === null)) continue;
    out[told ? before + 1 : before]?.push(...items);
  }
  return out;
}

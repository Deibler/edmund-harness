import { fmtTime, plainWords } from "@/lib/format";
import { TZ, comingDay, daysUntil, shortWhen } from "@/lib/time";
import type { ChatMessage, LibraryItem, Task, Topic, WorkItem } from "@api/chat/types";
import { keyOf, wordFor } from "../files/kind";
import type { Reminder } from "../reminders/upcoming";
import type { Place } from "../state/address";
import { type Closing, nameOf } from "../state/names";
import { type Work, asOne, eachWork } from "../tasks/group";
import { isRunning, placeOfWork, statusAndWhen } from "../tasks/words";
import { countdown } from "../topics/headline";
import { toPickUp } from "../topics/words";

/**
 * What matters now, each thing said the same way: what kind it is, the one
 * thing to see, and a line about it. Which come first is decided here. What is
 * being done at this moment is not among them: it stands at the side on every
 * page (tasks/WorkingRail.tsx).
 */
export type Glance = {
  id: string;
  label: string;
  value: string;
  /** Written small beside a number. */
  unit?: string;
  line: string;
  opens: Place;
  /** What is closed with it: a topic itself, anything else only from here. */
  closes: Closing;
  /** The one that waits for the person, and stands out. */
  lead?: boolean;
  topic?: Topic;
  file?: LibraryItem;
};

export type Known = {
  topics: Topic[];
  tasks: Task[];
  work: WorkItem[];
  reminders: Reminder[];
  files: LibraryItem[];
  messages: ChatMessage[];
  isClosed: (name: string) => boolean;
};

export const MOST_GLANCES = 6;
const DAY_MS = 86_400_000;

const place = (page: Place["page"], id: string | null = null): Place => ({ page, id });

const ofTopic = (topic: Topic, label: string): Glance => ({
  id: topic.id,
  label,
  value: topic.title,
  line: topic.summary,
  opens: place("topic", topic.id),
  closes: { topic: topic.id },
  topic,
});

function ofWork(work: Work, now: number): Glance {
  const one = asOne(work);
  return {
    id: work.id,
    label: "Just finished",
    value: one.title,
    line: one.outcome ?? statusAndWhen(one, now),
    opens: place(...placeOfWork(work)),
    closes: { things: work.items.map((w) => nameOf.agent(w.id)) },
  };
}

/** He has written in a task, and they have not been there since. */
const ofAnswer = ({ id, title, last }: Task): Glance => ({
  id,
  label: "New answer",
  value: title,
  line: plainWords(last.text),
  opens: place("task", id),
  closes: { things: [nameOf.answer(id, last.atMs)] },
});

function ofReminder(r: Reminder, now: number): Glance {
  const [value = "", unit] = fmtTime(r.atMs, TZ).split(" ");
  return {
    id: r.id,
    label: comingDay(r.atMs, now),
    value,
    unit,
    line: r.title,
    opens: place("reminders"),
    closes: { things: [nameOf.reminder(r.id, r.atMs)] },
  };
}

const ofFile = (file: LibraryItem): Glance => ({
  id: file.id,
  label: "Made for you",
  value: file.name,
  line: `${wordFor(file.name, file.kind)}, ${shortWhen(file.atMs)}`,
  opens: place("file", keyOf(file.url)),
  closes: { things: [nameOf.file(file.id)] },
  file,
});

function ofDay(topic: Topic, now: number): Glance[] {
  const day = countdown(topic, now);
  if (!day) return [];
  const { label, ...value } = day;
  return [
    {
      ...ofTopic(topic, label),
      ...value,
      line: `${topic.title}, ${comingDay(topic.day!.date, now)}`,
    },
  ];
}

/** The end of the conversation, wherever it was held. */
function leftOff({ messages, isClosed }: Known, now: number): Glance[] {
  const last = messages.findLast((m) => plainWords(m.text) !== "");
  if (!last || isClosed(nameOf.message(last.id))) return [];
  const who = last.from === "you" ? "You" : "Edmund";
  const where = last.medium === "messages" ? ", in Messages" : "";
  return [
    {
      id: "left-off",
      label: "Last message",
      value: plainWords(last.text).split("\n")[0]!,
      line: `${who}, ${shortWhen(last.atMs, now)}${where}`,
      opens: place("conversation"),
      closes: { things: [nameOf.message(last.id)] },
    },
  ];
}

const nearest = (a: Topic, b: Topic) =>
  daysUntil(a.day?.date ?? "9999-01-01") - daysUntil(b.day?.date ?? "9999-01-01");

/** The most pressing first, and no topic twice. */
export function glances(known: Known, now = Date.now(), most = MOST_GLANCES): Glance[] {
  const { topics, tasks, work, reminders, files, isClosed } = known;
  const open = toPickUp(topics, topics.length);
  const waiting = open.filter((t) => t.state === "waiting");
  const others = open.filter((t) => t.state !== "waiting");
  const made = files.filter((f) => f.origin === "made" && !isClosed(nameOf.file(f.id)));
  const answers = tasks.filter(
    (t) => t.unread && !t.closed && !isClosed(nameOf.answer(t.id, t.last.atMs)),
  );
  const finished = eachWork(work).filter(
    ({ items }) =>
      items.every((w) => !isRunning(w)) &&
      items.some((w) => now - (w.endedMs ?? 0) < DAY_MS && !isClosed(nameOf.agent(w.id))),
  );
  const next = reminders.filter((r) => !r.paused && !isClosed(nameOf.reminder(r.id, r.atMs)));
  const days = [...others].sort(nearest).flatMap((t) => ofDay(t, now));

  const inOrder: Glance[] = [
    ...waiting.slice(0, 1).map((t) => ({ ...ofTopic(t, "Your turn"), lead: true })),
    ...answers.slice(0, 2).map(ofAnswer),
    ...waiting.slice(1, 2).map((t) => ofTopic(t, "Your turn")),
    ...next.slice(0, 1).map((r) => ofReminder(r, now)),
    ...leftOff(known, now),
    ...days.slice(0, 1),
    ...made.slice(0, 1).map(ofFile),
    ...finished.slice(0, 1).map((w) => ofWork(w, now)),
    ...days.slice(1, 2),
    ...others.map((t) => ofTopic(t, "Pick up again")),
    ...next.slice(1, 2).map((r) => ofReminder(r, now)),
    ...made.slice(1, 3).map(ofFile),
  ];
  const seen = new Set<string>();
  return inOrder.filter(({ id }) => !seen.has(id) && seen.add(id)).slice(0, most);
}

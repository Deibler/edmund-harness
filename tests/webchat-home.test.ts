/** What the home page puts first, and how each thing is said. */
import { describe, expect, test } from "bun:test";
import type {
  ChatMessage,
  LibraryItem,
  Task,
  Topic,
  WorkItem,
} from "../dashboard/server/chat/types.ts";
import { type Known, glances } from "../dashboard/user-web/src/chat/home/glances.ts";
import type { Reminder } from "../dashboard/user-web/src/chat/reminders/upcoming.ts";
import { headline } from "../dashboard/user-web/src/chat/topics/headline.ts";

const NOW = new Date(2026, 11, 23, 13, 0).getTime();
const HOUR = 3_600_000;

const topic = (id: string, more: Partial<Topic> = {}): Topic => ({
  id,
  title: `Topic ${id}`,
  summary: `Where ${id} stands.`,
  area: "home",
  state: "open",
  lastMs: NOW,
  spans: [],
  facts: [],
  day: null,
  next: null,
  ...more,
});
const work = (id: string, more: Partial<WorkItem> = {}): WorkItem => ({
  id,
  kind: "agent",
  title: `Work ${id}`,
  status: "done",
  startedMs: NOW - HOUR,
  endedMs: NOW - HOUR / 2,
  ...more,
});
const task = (id: string, more: Partial<Task> = {}): Task => ({
  id,
  title: `Task ${id}`,
  last: { atMs: NOW - HOUR, from: "edmund", text: "**Here** it is." },
  unread: true,
  closed: false,
  ...more,
});
const reminder = (id: string, more: Partial<Reminder> = {}): Reminder => ({
  id,
  title: `Remind ${id}`,
  atMs: NOW + 2 * HOUR,
  repeats: null,
  paused: false,
  ...more,
});
const file = (id: string, more: Partial<LibraryItem> = {}): LibraryItem => ({
  id,
  name: `${id}.xlsx`,
  kind: "file",
  origin: "made",
  bytes: 10,
  atMs: NOW,
  url: `/api/file/${id}`,
  ...more,
});
const message = (text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
  id: text,
  clientId: null,
  atMs: NOW - HOUR,
  from: "edmund",
  text,
  format: "markdown",
  medium: "messages",
  files: [],
  reactions: [],
  replyTo: null,
  about: null,
  ...more,
});
const NOTHING: Known = {
  topics: [],
  tasks: [],
  work: [],
  reminders: [],
  files: [],
  messages: [],
  isClosed: () => false,
};
const shown = (known: Partial<Known>) => glances({ ...NOTHING, ...known }, NOW);

describe("the home page", () => {
  test("puts what waits for the person first, and only that stands out", () => {
    const got = shown({
      topics: [topic("a"), topic("b", { state: "waiting" }), topic("c", { state: "waiting" })],
      work: [work("w", { status: "running", endedMs: null })],
      reminders: [reminder("r")],
    });
    // What runs now is not here: it stands at the side on every page.
    expect(got.map((g) => g.id)).toEqual(["b", "c", "r", "a"]);
    expect(got.filter((g) => g.lead).map((g) => g.label)).toEqual(["Your turn"]);
  });

  test("shows six things at most, and nothing twice", () => {
    const day = { label: "Race day", date: "2027-01-02" };
    expect(shown({ topics: [topic("a", { day })] }).map((g) => g.label)).toEqual(["Race day"]);
    const got = shown({
      topics: ["a", "b", "c", "d", "e"].map((id) => topic(id, { day })),
      work: [work("w")],
      reminders: [reminder("r"), reminder("s")],
      files: [file("f"), file("g")],
      messages: [message("Done.")],
    });
    expect(got).toHaveLength(6);
    expect(new Set(got.map((g) => g.id)).size).toBe(6);
  });

  test("shows an answer they have not read yet, until they read it or close it", () => {
    const tasks = [task("a"), task("read", { unread: false }), task("shut", { closed: true })];
    const got = shown({ tasks });
    expect(got).toMatchObject([
      { label: "New answer", value: "Task a", line: "Here it is.", opens: { page: "task" } },
    ]);
    const { things } = got[0]!.closes as { things: string[] };
    const isClosed = (name: string) => things.includes(name);
    expect(shown({ tasks, isClosed })).toEqual([]);
    // The next answer in it is a new thing.
    const later = task("a", { last: { atMs: NOW, from: "edmund", text: "And more." } });
    expect(shown({ tasks: [later], isClosed })).toHaveLength(1);
  });

  test("leaves out what is over, paused or the person's own", () => {
    expect(
      shown({
        topics: [topic("a", { state: "finished" })],
        work: [work("old", { endedMs: NOW - 30 * HOUR })],
        reminders: [reminder("r", { paused: true })],
        files: [file("f", { origin: "sent" })],
        messages: [message("  ")],
      }),
    ).toEqual([]);
  });

  test("has the next one in the place of what they closed", () => {
    const known = {
      work: [work("w"), work("v")],
      reminders: [reminder("r"), reminder("s")],
      files: [file("f"), file("g")],
      messages: [message("Done.")],
    };
    const first = shown(known).slice(0, 4);
    expect(first.map((g) => g.id)).toEqual(["r", "left-off", "f", "w"]);
    const closed = first.flatMap((g) => ("things" in g.closes ? g.closes.things : []));
    const next = shown({ ...known, isClosed: (name) => closed.includes(name) });
    expect(next.map((g) => g.id)).toEqual(["s", "g", "v"]);
  });

  test("closes a reminder's next time only, and never the reminder", () => {
    const [soon] = shown({ reminders: [reminder("r")] });
    const { things } = soon!.closes as { things: string[] };
    const later = [reminder("r", { atMs: NOW + 26 * HOUR })];
    const got = shown({ reminders: later, isClosed: (name) => things.includes(name) });
    expect(got.map((g) => g.id)).toEqual(["r"]);
  });

  test("says a day as how long until it", () => {
    const [soon] = shown({
      topics: [
        topic("late", { day: { label: "Race day", date: "2027-03-14" } }),
        topic("soon", { title: "Kettle", day: { label: "Birthday", date: "2027-01-19" } }),
      ],
    });
    expect(soon).toMatchObject({ label: "Birthday", value: "27", unit: "days" });
    expect(soon?.line).toBe("Kettle, Jan 19");
  });

  test("shows the last words without their marks", () => {
    const [last] = shown({ messages: [message("**Yes.** It is `open`.\nMore")] });
    expect(last?.value).toBe("Yes. It is open.");
    expect(last?.line).toContain("Edmund");
    expect(last?.line).toContain("in Messages");
  });
});

describe("the one thing to see about a topic", () => {
  const facts = [{ label: "Total", value: "$257" }];
  test("is the day that matters while it is to come, and then a fact", () => {
    const day = (date: string) => ({ label: "Bookings open", date });
    expect(headline(topic("t", { facts, day: day("2026-12-24") }), NOW)?.value).toBe("Tomorrow");
    expect(headline(topic("t", { facts, day: day("2026-12-22") }), NOW)?.value).toBe("$257");
    expect(headline(topic("t"), NOW)).toBeNull();
  });
});

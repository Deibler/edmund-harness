/** What agents do for a conversation: what each was for, how they are put together, and what they did last. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { atPresent } from "../dashboard/server/chat/agent-record.ts";
import { TaskTopics } from "../dashboard/server/chat/task-topic.ts";
import type { StartData, Topic, WorkItem } from "../dashboard/server/chat/types.ts";
import { groupWork } from "../dashboard/user-web/src/chat/tasks/group.ts";
import { HE_TELLS } from "../dashboard/user-web/src/chat/tasks/words.ts";
import { agentLog, workLog } from "../dashboard/user-web/src/chat/tasks/work-log.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE } from "./helpers/chat-world.ts";

const NOON = Date.UTC(2026, 11, 1, 17);
const MIN = 60_000;

const topic = (id: string, title: string, summary: string, from = 0, to = 60): Topic => ({
  id,
  title,
  summary,
  area: "home",
  state: "open",
  facts: [],
  day: null,
  next: null,
  firstMs: NOON + from * MIN,
  lastMs: NOON + to * MIN,
  spans: [[NOON + from * MIN, NOON + to * MIN]],
});
const ROOF = topic("roof", "Shed roof", "Shingles and plywood for the shed.");
const LOGIN = topic("login", "Login expired", "A sign-in from a new browser.", 40, 50);

const item = (id: string, more: Partial<WorkItem> = {}): WorkItem => ({
  id,
  kind: "agent",
  title: id,
  team: null,
  topicId: null,
  outcome: null,
  status: "done",
  startedMs: NOON,
  endedMs: NOON + MIN,
  ...more,
});

describe("which topic a task was for", () => {
  const task = (title: string, asked: string, minutes = 45) => ({
    startedMs: NOON + minutes * MIN,
    title,
    asked,
  });
  const of = (t: ReturnType<typeof task>) => new TaskTopics().among("me", [ROOF, LOGIN])("a", t);

  test("is the one its words name, not the one that was nearest in time", () => {
    expect(of(task("Compare prices", "Compare shingles for the shed roof."))).toBe("roof");
  });
  test("is none when its words name none, or when nobody was talking about it", () => {
    expect(of(task("Find a dentist", "One that is open in the evening."))).toBeNull();
    // One word in common with what was said about it is chance.
    expect(of(task("Price a kitchen", "Cabinets of plywood, for a corner."))).toBeNull();
    expect(of(task("Compare prices", "Compare shingles for the shed roof.", 600))).toBeNull();
  });
  test("is worked out once, and again when a topic or the task's name changes", () => {
    const topics = new TaskTopics();
    let read = 0;
    const seen = (title: string) => ({
      ...task(title, ""),
      get asked() {
        read++;
        return "Look at the usual places.";
      },
    });
    const ask = (title: string, list = [ROOF, LOGIN]) => topics.among("me", list)("a", seen(title));
    expect([ask("Compare prices"), ask("Compare prices")]).toEqual([null, null]);
    expect(read).toBe(1);
    expect(ask("Compare shingles for the shed roof")).toBe("roof");
    expect(ask("Compare prices", [{ ...ROOF, title: "Compare prices" }, LOGIN])).toBe("roof");
    // Somebody else's topics are not mixed with these.
    expect(topics.among("them", [LOGIN])("a", seen("Compare shingles"))).toBeNull();
  });
});

describe("tasks put together", () => {
  const names = (items: WorkItem[]) =>
    groupWork(items, [ROOF]).map((w) => [w.title, w.items.map((i) => i.id)]);

  test("go by their topic, and one alone by its own name", () => {
    expect(names([item("a", { topicId: "roof" }), item("b", { topicId: "roof" })])).toEqual([
      ["Shed roof", ["a", "b"]],
    ]);
    expect(names([item("a", { topicId: "roof" })])).toEqual([["a", ["a"]]]);
  });
  test("are put where they belong by all of them, however few are shown", () => {
    const items = [item("a", { topicId: "roof" }), item("b", { topicId: "roof" })];
    const [only] = groupWork(items, [ROOF], (w) => w.id === "b");
    expect(only).toMatchObject({ area: "home", items: [{ id: "b" }] });
    expect(groupWork(items, [ROOF], () => false)).toEqual([]);
    expect(only!.id).toBe(groupWork(items, [ROOF])[0]!.id);
  });
  test("those on one job go by its name, whatever topic each was near", () => {
    const team = { id: "t", title: "Saturday's roof" };
    const crew = [item("a", { team, topicId: "roof" }), item("b", { team })];
    expect(names(crew)).toEqual([["Saturday's roof", ["a", "b"]]]);
    // With one of them still at it, that one is still on the job.
    const [left] = groupWork(crew, [ROOF], (w) => w.id === "b");
    expect(left).toMatchObject({ title: "Saturday's roof", job: true, area: "home" });
  });
  test("a team from before jobs had names has none", () => {
    const team = { id: "t", title: null };
    expect(names([item("a", { team }), item("b", { team })])).toEqual([[null, ["a", "b"]]]);
  });
  test("the same job again belongs with the time it had a topic", () => {
    const again = { title: "Morning check" };
    expect(names([item("a", again), item("b", { ...again, topicId: "roof" })])).toEqual([
      ["Shed roof", ["a", "b"]],
    ]);
  });
});

test("what an agent is doing is its last step, or that it is thinking", () => {
  const did = (on: string) => ({ kind: "did" as const, at: 1, label: "reading files", on });
  expect(atPresent([])).toBe("Getting started");
  expect(atPresent([did("a"), did("b")])).toBe("Reading files: b");
  const said = { kind: "said" as const, at: 2, text: "Found it." };
  expect(atPresent([did("a"), said])).toBe("Thinking it over");
});

test("an agent's last words are left out only where they are its report", () => {
  const record = [
    { kind: "said" as const, at: 1, text: "Looking." },
    { kind: "said" as const, at: 2, text: "Three were found.\n" },
  ];
  const said = (report: string | null) => workLog(record, 3, report).length;
  expect([said("Three were found."), said("Something else."), said(null)]).toEqual([1, 2, 2]);
});

describe("an agent's thread", () => {
  const RECORD = [
    { kind: "said" as const, at: 1, text: "Looking." },
    { kind: "said" as const, at: 2, text: "Three were found." },
  ];
  const kinds = (
    more: Partial<WorkItem>,
    thread: { asked: string | null; result: string | null },
  ) => agentLog(item("a", more), thread, RECORD).map((e) => e.kind);
  const thread = { asked: "Look for tents.", result: "Three were found." };

  test("begins with what Edmund asked, and is open at the end while it works", () => {
    const more = { status: "running" as const, endedMs: null };
    expect(kinds(more, { ...thread, result: null })).toEqual(["told", "said", "said"]);
  });
  test("ends with how it went and what it wrote, once each", () => {
    expect(kinds({}, thread)).toEqual(["told", "said", "ended", "report"]);
  });
  test("says what became of one that has nothing to show", () => {
    const ended = (more: Partial<WorkItem>) =>
      agentLog(item("a", more), { asked: null, result: null }, []).at(-1);
    expect(ended({ status: "failed", outcome: "x" })).toMatchObject({
      text: "This agent did not finish.",
    });
    expect(ended({})).toMatchObject({ kind: "ended", text: HE_TELLS });
    expect(ended({ outcome: "Two will do." })).toMatchObject({ text: "Two will do." });
  });
});

describe("on the site", () => {
  let site: ChatSite;
  beforeEach(() => {
    site = new ChatSite();
  });
  afterEach(() => site.close());

  test("a step in the background is a task once it takes a minute", async () => {
    const sam = PEOPLE.friend.handle;
    site.world.jobRan(sam, "quick", NOON, NOON + 4_000);
    site.world.jobRan(sam, "long", NOON, NOON + 2 * MIN);
    const { work } = await site.json<StartData>("/api/start", site.world.signIn(sam).cookie);
    expect(work.map((w) => w.id)).toEqual(["long"]);
  });
});

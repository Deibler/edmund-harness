/** Earlier topics, put in front of Edmund when they come up again, and read back with a tool. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { topicsForIn } from "../src/channels/turn/notes.ts";
import type { Config } from "../src/config/config.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { topicTools } from "../src/mcp/tools/topics.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { TopicNotes } from "../src/topics/notes.ts";
import { keepsTopics } from "../src/topics/start.ts";
import type { Topic } from "../src/topics/types.ts";
import { ChatWorld, PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";

const NOW = Date.UTC(2026, 11, 20, 15);
const DAY = 86_400_000;
const ROBIN = PEOPLE.operator.handle;
const KEY = keyOf(ROBIN);

const topic = (title: string, daysAgo: number, over: Partial<Topic> = {}): Topic => ({
  id: title,
  title,
  summary: `Where ${title} stands.`,
  area: "other",
  state: "open",
  lastMs: NOW - daysAgo * DAY,
  spans: [],
  facts: [],
  day: null,
  next: null,
  ...over,
});

describe("what a message is given", () => {
  let topics: Topic[];
  let compactedMs: number;
  let now: number;
  let notes: TopicNotes;
  const say = (message: string, newThread = false) => notes.forMessage(KEY, message, newThread);

  beforeEach(() => {
    now = NOW;
    compactedMs = 0;
    topics = [
      topic("Truck brakes", 2),
      topic("Ferry for the cabin", 12, {
        state: "waiting",
        facts: [{ label: "Best boat", value: "10:30 am" }],
        day: { label: "Bookings open", date: "2027-05-12" },
      }),
      topic("Hall paint", 40, { state: "finished" }),
      topic("Old plan", 80),
    ];
    notes = new TopicNotes({
      store: { list: () => topics },
      lastCompactAtMs: () => compactedMs,
      now: () => now,
    });
  });

  test("a topic it names, with what is known of it, once", () => {
    say("hi");
    const note = say("did you ever hear about the cabin ferry?")!;
    expect(note.named).toEqual(["Ferry for the cabin"]);
    expect(note.text).toContain("Best boat: 10:30 am; Bookings open: 2027-05-12.");
    expect(note.text).toContain("you asked and have no answer yet");
    expect(say("the cabin ferry again")).toBeNull();
  });

  test("one word is enough when no other topic has it, and not when one does", () => {
    say("hi");
    expect(say("any word from the ferry people?")!.named).toEqual(["Ferry for the cabin"]);
    topics.push(topic("Hall lights", 20));
    expect(say("the hall again")).toBeNull();
    // Too short to mean one thing.
    topics.push(topic("Car key", 20));
    expect(say("I left the car")).toBeNull();
  });

  test("a finished or long quiet one is found by name, and never listed", () => {
    expect(say("hi")!.text).not.toMatch(/Hall paint|Old plan/);
    expect(say("what was the paint in the hall")!.named).toEqual(["Hall paint"]);
    expect(say("remember the old plan?")!.named).toEqual(["Old plan"]);
  });

  test("what is open, once, and again after a compaction or in a new thread", () => {
    expect(say("morning")).toMatchObject({ named: [], listed: 2 });
    expect(say("morning")).toBeNull();
    now += 60_000;
    compactedMs = now;
    now += 60_000;
    expect(say("so")!.listed).toBe(2);
    expect(say("so")).toBeNull();
    expect(say("so", true)!.listed).toBe(2);
  });

  test("one named in the message is not listed a second time", () => {
    const note = say("the truck brakes squeal")!;
    expect(note).toMatchObject({ named: ["Truck brakes"], listed: 1 });
    expect(note.text).toMatch(/Also open.*Ferry for the cabin \(you asked, no answer yet\)/);
    expect(note.text).not.toMatch(/Also open.*Truck brakes/);
  });

  test("today's talk is left out while it is in context, and given once it is compacted away", () => {
    topics = [topic("Shed roof", 0.1)];
    expect(say("the shed roof")).toBeNull();
    compactedMs = NOW - 0.05 * DAY;
    expect(say("the shed roof")!.named).toEqual(["Shed roof"]);
  });
});

describe("the tool", () => {
  let world: ChatWorld;
  const context = (over: Partial<ToolContext> = {}): ToolContext =>
    ({
      config: { ...world.deps.config, topics: { enabled: true, model: "" } },
      chatDb: world.deps.chatDb,
      contacts: new ContactBook([]),
      sessionKey: KEY,
      chatGuids: [dmOf(ROBIN)],
      dataDir: world.dataDir,
      ...over,
    }) as ToolContext;
  const ask = async (args: object, ctx = context()) => {
    const [tool] = topicTools(ctx);
    const [answer] = (await tool!.handler(args)).content;
    return (answer as { text: string }).text;
  };

  beforeEach(() => {
    world = new ChatWorld();
    const said = (text: string, atMs: number, from: string | null = ROBIN) =>
      world.text(dmOf(ROBIN), { from, text, atMs });
    said("Before any of it", NOW - 9 * DAY);
    said("Sam and I have the cabin in July", NOW - 5 * DAY);
    said("Want me to look into the ferry?", NOW - 5 * DAY + 1_000, null);
    said("Nothing to do with it", NOW - 4 * DAY);
    said("Did you find out about the ferry", NOW - 3 * DAY);
    const kept = { area: "travel" as const, facts: [], day: null, next: null, id: null };
    world.deps.topics.keep(
      KEY,
      [
        {
          ...kept,
          title: "Ferry for the cabin",
          summary: "Bookings open in May.",
          state: "open",
          spans: [
            [NOW - 5 * DAY, NOW - 5 * DAY + 1_000],
            [NOW - 3 * DAY, NOW - 3 * DAY],
          ],
        },
        {
          ...kept,
          title: "Cabin roof",
          summary: "Patched.",
          state: "finished",
          spans: [[NOW - 9 * DAY, NOW - 9 * DAY]],
        },
      ],
      { throughMs: NOW, caughtUp: true },
    );
  });
  afterEach(() => world.close());

  test("lists what is open, and what is finished when asked", async () => {
    expect(await ask({})).toMatch(/^- Ferry for the cabin \(open, .*\): Bookings open in May\.$/);
    expect(await ask({ finished: true })).toContain("Cabin roof (finished");
  });

  test("reads back what was said about one, and nothing else", async () => {
    const said = await ask({ topic: "the ferry" });
    expect(said).toContain("Sam and I have the cabin in July");
    expect(said).toContain("Want me to look into the ferry?");
    expect(said).toContain("Did you find out about the ferry");
    expect(said).not.toMatch(/Before any of it|Nothing to do with it/);
  });

  test("says which it could be, and what there is when nothing fits", async () => {
    expect(await ask({ topic: "cabin" })).toMatch(/could be any of these.*\n- .*\n- /);
    expect(await ask({ topic: "boat engine" })).toMatch(/No topic is called "boat engine"/);
  });

  test("is there only for a direct conversation that topics are kept of", () => {
    const { config } = context();
    const off = { ...config, topics: { enabled: false, model: "" } } as Config;
    expect(topicTools(context())).toHaveLength(1);
    expect(topicTools(context({ config: off }))).toEqual([]);
    expect(topicTools(context({ sessionKey: "subagent:abc" }))).toEqual([]);
    expect(keepsTopics(config, KEY)).toBe(true);
    expect(keepsTopics(config, "imessage:dm:+15550109999")).toBe(false);
    expect(keepsTopics(config, "imessage:group:chat1")).toBe(false);
    expect(keepsTopics(config, "sms:dm:+15550100001")).toBe(false);
  });
});

test("a lookup that fails costs the note, never the turn", () => {
  const broken = { topicsFor: () => raise("database is locked") };
  expect(topicsForIn(broken, KEY as SessionKey, "the ferry", false)).toBeUndefined();
  expect(topicsForIn({ topicsFor: () => "note" }, KEY as SessionKey, "hi", false)).toBe("note");
  expect(topicsForIn({ topicsFor: () => "note" }, KEY as SessionKey, " ", false)).toBeUndefined();
});
const raise = (why: string): never => {
  throw new Error(why);
};

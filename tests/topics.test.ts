/** Sorting a conversation into topics: what is asked, what is believed, and when. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { HistoryLine } from "../src/imessage/types.ts";
import { portalPath } from "../src/portal/token.ts";
import { type AskSorter, TopicKeeper } from "../src/topics/keeper.ts";
import { readSorted, sortInput } from "../src/topics/sort.ts";
import { startTopics } from "../src/topics/start.ts";
import type { Topic } from "../src/topics/types.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";
import { inItsOwnTime } from "./helpers/clock.ts";
import { until } from "./helpers/wait.ts";

inItsOwnTime();

const ROBIN = PEOPLE.operator.handle;
const KEY = keyOf(ROBIN);
const line = (i: number, text: string, fromMe = false): HistoryLine => ({
  msgGuid: `g${i}`,
  rowId: i,
  timestampMs: i * 1_000,
  fromHandle: ROBIN,
  fromMe,
  text,
  isTapback: false,
  tapbackTargetIsMe: false,
  tapbackTargetHandle: "",
});
const LINES = Array.from({ length: 10 }, (_, i) => line(i + 1, `m${i + 1}`));
const SHED: Topic = {
  id: "shed-id",
  title: "Shed roof",
  summary: "The list is written.",
  area: "home",
  state: "open",
  lastMs: 1,
  spans: [],
  facts: [{ label: "Total", value: "$257" }],
  day: { label: "Store opens", date: "2027-01-04" },
  next: null,
};
const entry = (over: object = {}) => ({
  ref: null,
  title: "Truck brakes",
  summary: "Pads are ordered.",
  state: "open",
  area: "home",
  facts: [],
  day: null,
  next: null,
  messages: "2-4",
  ...over,
});
const answer = (...topics: object[]) => JSON.stringify({ topics });
const read = (...topics: object[]) => readSorted(answer(...topics), [SHED], LINES);

describe("the model's answer", () => {
  test("becomes stretches of the conversation, carrying on a topic it names", () => {
    expect(read(entry({ ref: "t1", messages: "2-4, 9" }))).toMatchObject([
      {
        id: "shed-id",
        spans: [
          [2_000, 4_000],
          [9_000, 9_000],
        ],
      },
    ]);
  });

  test("is held to the messages and topics it was given", () => {
    expect(read(entry({ messages: "8-400" }))![0]!.spans).toEqual([[8_000, 10_000]]);
    expect(
      read(entry({ messages: "50-60" }), entry({ messages: "" }), entry({ title: " " })),
    ).toEqual([]);
    expect(read(entry({ ref: "t7", area: "gossip", state: "?" }))).toMatchObject([
      { id: null, area: "other", state: "open" },
    ]);
    // One topic answered for twice is taken once.
    expect(read(entry({ ref: "t1" }), entry({ ref: "t1", messages: "5" }))).toHaveLength(1);
    expect(readSorted("I could not do that.", [], LINES)).toBeNull();
    expect(readSorted('{"topics":"none"}', [], LINES)).toBeNull();
  });

  test("brings facts, a day and a next line only when they are fit to show", () => {
    const fact = (label: unknown, value: unknown) => ({ label, value });
    const [topic] = read(
      entry({
        facts: [fact("Total", " $257\n"), fact("", "x"), fact("Only a label", null), null]
          .concat([fact("Two", "2"), fact("Three", "3"), fact("Four", "4")])
          .concat([fact("Five", "5")]),
        day: { label: "Race day", date: "2027-03-14" },
        next: "x".repeat(200),
      }),
    )!;
    expect(topic!.facts).toEqual([fact("Total", "$257"), fact("Two", "2"), fact("Three", "3")]);
    expect(topic!.day).toEqual({ label: "Race day", date: "2027-03-14" });
    expect(topic!.next!.length).toBeLessThanOrEqual(90);
    for (const day of [
      { label: "Race day", date: "March 14" },
      { label: "Race day", date: "2027-13-40" },
      { label: "", date: "2027-03-14" },
      "2027-03-14",
      null,
    ]) {
      expect(read(entry({ day }))![0]!.day).toBeNull();
    }
    expect(read(entry({ facts: "none", next: "  " }))).toMatchObject([{ facts: [], next: null }]);
  });

  test("is asked for with the topics so far and each message on one line", () => {
    const input = sortInput([SHED], [line(1, "two\nlines"), line(2, "yes", true)]);
    // What is known of it goes along, so an answer can keep what still holds.
    expect(input).toContain(
      "t1 [home, open] Shed roof: The list is written. (Total: $257; Store opens: 2027-01-04)",
    );
    expect(input).toMatch(/^1\. .* Them: two lines$/m);
    expect(input).toMatch(/^2\. .* Edmund: yes$/m);
    expect(input).not.toContain("shed-id");
  });

  test("never carries what would sign somebody in", () => {
    const site = new ChatSite();
    try {
      for (let i = 0; i < 20; i++) {
        const { ticket, code } = site.world.deps.access.invite(keyOf(PEOPLE.operator.handle));
        const input = sortInput(
          [],
          [
            line(1, `https://chat.example.com/open#${ticket}`, true),
            line(2, `On another computer, go to chat.example.com and enter ${code}.`, true),
            line(3, "The part is 555-010-0001, order it"),
          ],
        );
        expect(input).not.toContain(ticket);
        expect(input).not.toContain(code);
        expect(input).toContain("Edmund: https://chat.example.com/open\n");
        expect(input).toContain("go to chat.example.com and enter (code).");
        expect(input).toContain("The part is 555-010-0001, order it");
      }
    } finally {
      site.close();
    }
  });
});

describe("what leaves this machine to be sorted", () => {
  const said = (text: string) => sortInput([], [line(1, text)]).split(" Them: ")[1]!;

  test("has no address that opens anything, no code and no password", () => {
    const secret = Buffer.alloc(32, 7);
    const page = `https://edmund.example.com${portalPath(secret, KEY)}`;
    expect(said(`Yours to change: ${page}, any time`)).toBe(
      "Yours to change: https://edmund.example.com/u/(token)/(token), any time",
    );
    expect(said("It is up: https://some-four-made-words.trycloudflare.com/login")).toBe(
      "It is up: (link)",
    );
    expect(said("https://shop.example.com/reset?token=abc123&u=9 or /cart")).toBe(
      "https://shop.example.com/reset or /cart",
    );
    for (const code of ["481920", "481 920", "481-920", "G-481920", "4819"])
      expect(said(`Your verification code is ${code}.`)).toBe("Your verification code is (code).");
    expect(said("the wifi password is hunter2-Blue!")).toBe("the wifi password is (left out)");
  });

  test("still says what the talk was about", () => {
    const plain = [
      "The race is on 2027-03-14, bib 4821, call 555-010-0001",
      "The pass is closed; the code changes on 2027-01-02",
      "https://lumber.example.com/roofing/ridgeline-shingles-30-year costs $257",
    ];
    for (const text of plain) expect(said(text)).toBe(text);
  });

  test("ends a long message between words, so that no key is cut out of recognition", () => {
    const key = `sk-ant-${"a1".repeat(20)}`;
    expect(said(`${"word ".repeat(50)}${key}`)).not.toContain("sk-ant");
  });

  test("has no line with a key in it, this machine's or a vendor's", async () => {
    const site = new ChatSite();
    const real = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      sent.push(init.body);
      return Response.json({ choices: [{ message: { content: answer() } }] });
    }) as unknown as typeof fetch;
    const config = structuredClone(site.world.deps.config);
    config.topics.enabled = true;
    config.keys.openrouter = "the-key-that-pays-for-this-0001";
    const topics = startTopics(config, site.world.deps.chatDb, site.world.deps.contacts, () => 0)!;
    try {
      const texts = [
        "the shed needs a roof",
        `this one? ${config.keys.openrouter}`,
        `or sk-ant-${"a1".repeat(20)}`,
        "the plywood goes on first",
      ];
      for (const [i, text] of texts.entries())
        site.world.text(dmOf(ROBIN), { from: ROBIN, text, atMs: Date.now() - 9_000 + i });
      topics.opened(KEY);
      await until(() => sent.length > 0);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("the shed needs a roof");
      expect(sent[0]).toContain("the plywood goes on first");
      expect(sent[0]).not.toContain(config.keys.openrouter);
      expect(sent[0]).not.toContain("sk-ant");
    } finally {
      globalThis.fetch = real;
      topics.close();
      site.close();
    }
  });
});

describe("the keeper", () => {
  let site: ChatSite;
  let asked: string[];
  let reply: (input: string) => string | null;
  let keeper: TopicKeeper;
  let kept: boolean;
  const now = Date.UTC(2026, 11, 20, 15);
  const say = (i: number) =>
    site.world.text(dmOf(ROBIN), { from: ROBIN, text: `about the shed ${i}`, atMs: now - 1e6 + i });
  const ask: AskSorter = async ({ input }) => {
    asked.push(input);
    return reply(input);
  };
  const count = (input: string) => input.split("# Messages\n")[1]!.split("\n").length;

  beforeEach(() => {
    site = new ChatSite();
    asked = [];
    kept = true;
    reply = (input) => {
      const ref = input.includes("t1 ") ? "t1" : null;
      return answer(entry({ ref, title: "Shed roof", messages: `1-${count(input)}` }));
    };
    keeper = new TopicKeeper({
      store: site.world.deps.topics,
      chatDb: site.world.deps.chatDb,
      chatGuids: () => [dmOf(ROBIN)],
      keeps: () => kept,
      ask,
      now: () => now,
    });
  });
  afterEach(() => {
    keeper.close();
    site.close();
  });

  test("reads back in parts the first time, then only what is new", async () => {
    for (let i = 0; i < 250; i++) say(i);
    expect(await keeper.catchUp(KEY)).toBe(true);
    expect(asked.map(count)).toEqual([120, 120, 10]);
    const { topics } = site.world.deps;
    expect(topics.progress(KEY)?.caughtUp).toBe(true);
    // Three parts, one matter: one topic, of three stretches.
    expect(topics.list(KEY, 9).map((t) => [t.title, t.spans.length])).toEqual([["Shed roof", 3]]);
    say(300);
    await keeper.catchUp(KEY);
    expect(count(asked.at(-1)!)).toBe(1);
    await keeper.catchUp(KEY);
    expect(asked).toHaveLength(4);
  });

  test("a part that fails is read again, and what came before it is kept", async () => {
    for (let i = 0; i < 130; i++) say(i);
    const works = reply;
    reply = (input) => (asked.length === 2 ? null : works(input));
    expect(await keeper.catchUp(KEY)).toBe(false);
    expect(site.world.deps.topics.progress(KEY)?.caughtUp).toBe(false);
    expect(await keeper.catchUp(KEY)).toBe(true);
    expect(asked.map(count)).toEqual([120, 10, 10]);
  });

  test("an empty conversation is caught up, and nothing is asked", async () => {
    expect(await keeper.catchUp(KEY)).toBe(true);
    expect(site.world.deps.topics.progress(KEY)?.caughtUp).toBe(true);
    expect(asked).toEqual([]);
  });

  test("a conversation topics are not kept of is never read", async () => {
    say(1);
    kept = false;
    keeper.opened(KEY);
    await Bun.sleep(20);
    expect(asked).toEqual([]);
    kept = true;
    keeper.opened(KEY);
    await Bun.sleep(50);
    expect(asked).toHaveLength(1);
  });

  test("two conversations are read one after the other", async () => {
    say(1);
    let atOnce = 0;
    let most = 0;
    const slow = new TopicKeeper({
      store: site.world.deps.topics,
      chatDb: site.world.deps.chatDb,
      chatGuids: () => [dmOf(ROBIN)],
      keeps: () => true,
      ask: async () => {
        most = Math.max(most, ++atOnce);
        await Bun.sleep(20);
        atOnce--;
        return answer();
      },
      now: () => now,
    });
    slow.opened(KEY);
    slow.opened(keyOf(PEOPLE.friend.handle));
    await Bun.sleep(90);
    slow.close();
    expect(most).toBe(1);
  });
});

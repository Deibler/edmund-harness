/** What one signed-in person, or a page that went wrong, can ask of the site: no more than its share. */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeClock } from "../dashboard/server/chat/clock.ts";
import { searchesInTurn } from "../dashboard/server/chat/searches.ts";
import type { Timeline } from "../dashboard/server/chat/timeline.ts";
import { installLogSink, uninstallLogSink } from "../src/util/log-sink.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const ROBIN = PEOPLE.operator.handle;
const SAM = PEOPLE.friend.handle;
const CHAT = dmOf(ROBIN);
const HOUR = 3_600_000;

let site: ChatSite;
let cookie: string;
let ending: AbortController;
beforeEach(() => {
  site = new ChatSite();
  cookie = site.world.signIn(ROBIN).cookie;
  ending = new AbortController();
});
afterEach(async () => {
  ending.abort();
  await Bun.sleep(5);
  site.close();
});

/** An open page nobody is reading: a phone that went to sleep. */
const sleeping = (as = cookie) => site.ask("/api/live", { cookie: as, signal: ending.signal });
const say = (text: string, atMs = Date.now()) => site.world.text(CHAT, { from: ROBIN, text, atMs });

/** The rows each read of texts brings back, in the order the reads happen. */
function countTexts(): number[] {
  const { chatDb } = site.world.deps;
  const rows: number[] = [];
  const query = chatDb.query.bind(chatDb);
  chatDb.query = ((sql: string) => {
    const q = query(sql);
    if (!sql.includes("cmj.message_date >= ?")) return q;
    const all = (...args: never[]) => {
      const found = q.all(...args);
      rows.push(found.length);
      return found;
    };
    return { all };
  }) as unknown as typeof chatDb.query;
  return rows;
}

describe("open pages", () => {
  test("have a limit for the person, whichever browsers they are in", async () => {
    const other = site.world.signIn(ROBIN).cookie;
    for (let i = 0; i < 24; i++) expect((await sleeping(i % 2 ? cookie : other)).status).toBe(200);
    expect((await sleeping()).status).toBe(429);
    expect((await sleeping(site.world.signIn(ROBIN).cookie)).status).toBe(429);
    expect((await sleeping(site.world.signIn(SAM).cookie)).status).toBe(200);
  });

  test("give their place back when it is the server that lets them go", async () => {
    for (let i = 0; i < 24; i++) await sleeping();
    expect((await sleeping()).status).toBe(429);
    await Bun.sleep(20);
    for (let i = 0; i < 2_500; i++) {
      site.daemon.emit({ type: "text", id: "t1", from: i, text: "a word " });
    }
    await Bun.sleep(50);
    expect((await sleeping()).status).toBe(200);
  });

  test("give it back once, though the browser goes as well", async () => {
    const leaving = new AbortController();
    const going = await site.ask("/api/live", { cookie, signal: leaving.signal });
    for (let i = 0; i < 23; i++) await sleeping();
    leaving.abort();
    await going.body?.cancel().catch(() => {});
    expect((await sleeping()).status).toBe(200);
    expect((await sleeping()).status).toBe(429);
  });

  test("of one person read a change once between them", async () => {
    say("earlier", Date.now() - HOUR);
    const pages = await Promise.all([1, 2, 3, 4].map(() => site.live("/api/live", cookie)));
    for (const p of pages) await p.next("link", (e) => e.up);
    const reads = countTexts();
    say("a new one");
    for (const p of pages) {
      const { messages } = await p.next("messages");
      expect(messages.map((m) => m.text)).toEqual(["a new one"]);
    }
    expect(reads).toHaveLength(1);
    for (const p of pages) p.close();
  });

  test("outlive a read that fails, and hear what it would have told them", async () => {
    const live = await site.live("/api/live", cookie);
    await live.next("link", (e) => e.up);
    const { chatDb } = site.world.deps;
    const query = chatDb.query;
    chatDb.query = () => {
      throw new Error("database is locked");
    };
    say("said while it was locked");
    await Bun.sleep(1_000);
    chatDb.query = query;
    const { messages } = await live.next("messages");
    expect(messages.map((m) => m.text)).toEqual(["said while it was locked"]);
    live.close();
  });
});

test("one page that cannot be told does not keep a change from the others", async () => {
  const clock = new ChangeClock([site.world.deps.chatDb.db]);
  let told = 0;
  const leave = [
    clock.onChange(() => {
      throw new Error("no");
    }),
    clock.onChange(() => told++),
  ];
  say("something");
  await Bun.sleep(600);
  for (const undo of leave) undo();
  expect(told).toBeGreaterThan(0);
});

describe("a failure that does not go away", () => {
  const MIN = 60_000;
  let logs: string;
  beforeEach(() => {
    logs = mkdtempSync(join(tmpdir(), "edmund-load-"));
    installLogSink(logs, "", "test.log", { echo: false, instrument: false });
    jest.useFakeTimers();
    // Clear of the minute in which another test's failure was said.
    jest.setSystemTime(Date.now() + 10 * MIN);
  });
  afterEach(() => {
    jest.useRealTimers();
    uninstallLogSink();
    rmSync(logs, { recursive: true, force: true });
  });
  const lines = () => readFileSync(join(logs, "test.log"), "utf8").match(/could not .*/g) ?? [];

  test("is tried less and less often, and said once a minute for every page", () => {
    const clock = new ChangeClock([site.world.deps.chatDb.db]);
    let tries = 0;
    let broken = true;
    const pages = Array.from({ length: 24 }, () =>
      clock.onChange(() => {
        tries++;
        if (broken) throw new Error("cannot be read");
      }),
    );
    say("the one that cannot be read");
    jest.advanceTimersByTime(60 * MIN);
    // 9,000 looks: each page was tried about every 26 s, not at every look.
    expect(tries / 24).toBeGreaterThan(100);
    expect(tries / 24).toBeLessThan(160);
    expect(lines().length).toBeGreaterThan(30);
    expect(lines().length).toBeLessThanOrEqual(60);

    // Something new is told at once, however long it has been failing.
    broken = false;
    tries = 0;
    say("a good one");
    jest.advanceTimersByTime(400);
    expect(tries).toBe(24);
    // And one that was told is left alone until there is more.
    jest.advanceTimersByTime(MIN);
    expect(tries).toBe(24);
    for (const undo of pages) undo();
  });

  test("in what stands beside the conversation is said once a minute too", async () => {
    const live = await sleeping();
    site.world.deps.topics.list = () => {
      throw new Error("database is locked");
    };
    jest.advanceTimersByTime(10 * MIN);
    expect(lines().length).toBeGreaterThan(5);
    expect(lines().length).toBeLessThanOrEqual(11);
    await live.body?.cancel();
  });
});

test("a HEAD under /api is refused, and opens nothing", async () => {
  for (let i = 0; i < 30; i++) {
    expect((await site.ask("/api/live", { cookie, method: "HEAD" })).status).toBe(405);
  }
  expect((await sleeping()).status).toBe(200);
  expect((await site.ask("/", { method: "HEAD" })).status).toBe(200);
});

test("a topic reads its own stretches and nothing before them", async () => {
  const start = Date.now() - 100 * HOUR;
  for (let i = 0; i < 90; i++) say(`message ${i}`, start + i * HOUR);
  const spans = [10, 40, 80].map((i): [number, number] => [
    start + i * HOUR,
    start + (i + 1) * HOUR,
  ]);
  const { topics } = site.world.deps;
  const rest = { summary: "", area: "home" as const, state: "open" as const, facts: [] };
  const topic = { id: null, title: "Roof", ...rest, day: null, next: null, spans };
  topics.keep(keyOf(ROBIN), [topic], { throughMs: Date.now(), caughtUp: true });
  const [kept] = topics.list(keyOf(ROBIN), 1);
  const reads = countTexts();
  const { messages } = await site.json<{ messages: Array<{ text: string }> }>(
    `/api/topics/${kept!.id}`,
    cookie,
  );
  expect(messages.map((m) => m.text)).toEqual([10, 11, 40, 41, 80, 81].map((i) => `message ${i}`));
  expect(reads).toEqual([2, 2, 2]);
});

test("one person's searches run one at a time, with room for others between", async () => {
  const began: Array<{ who: string; at: number }> = [];
  const timeline = {
    search: (of: { sessionKey: string }) => {
      began.push({ who: of.sessionKey, at: performance.now() });
      return [];
    },
  } as unknown as Timeline;
  const search = searchesInTurn(timeline);
  const of = (handle: string) => ({ sessionKey: keyOf(handle) as never, chatGuids: [] });
  await Promise.all([search(of(ROBIN), "a"), search(of(ROBIN), "b"), search(of(SAM), "c")]);
  expect(began.map((b) => b.who)).toEqual([keyOf(ROBIN), keyOf(SAM), keyOf(ROBIN)]);
  expect(began[1]!.at - began[0]!.at).toBeLessThan(50);
  expect(began[2]!.at - began[0]!.at).toBeGreaterThan(100);
});

/** Opening the page is free: the daemon looks back through a conversation only when something new was said. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { TopicKeeper } from "../src/topics/keeper.ts";
import { sideTranscriptOf } from "../src/webchat/transcript.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const ROBIN = PEOPLE.operator.handle;
const KEY = keyOf(ROBIN);

let site: ChatSite;
let keeper: TopicKeeper;
let now: number;
let reads: number;
let works: boolean;
const say = (text: string) => site.world.text(dmOf(ROBIN), { from: ROBIN, text, atMs: now - 1 });

beforeEach(() => {
  site = new ChatSite();
  now = Date.UTC(2026, 11, 20, 15);
  reads = 0;
  works = true;
  const { chatDb, store, topics } = site.world.deps;
  chatDb.side = sideTranscriptOf(store);
  const query = chatDb.query.bind(chatDb);
  chatDb.query = ((sql: string) => {
    if (sql.includes("attributedBody")) reads++;
    return query(sql);
  }) as typeof chatDb.query;
  keeper = new TopicKeeper({
    store: topics,
    chatDb,
    chatGuids: () => [dmOf(ROBIN)],
    keeps: () => true,
    ask: async () => (works ? JSON.stringify({ topics: [] }) : null),
    now: () => now,
  });
});
afterEach(() => {
  keeper.close();
  site.close();
});

const open = async (times = 1) => {
  for (let i = 0; i < times; i++) {
    keeper.opened(KEY);
    await Bun.sleep(3);
  }
};

test("a page opened over and over is one look", async () => {
  say("about the shed");
  await open(20);
  expect(reads).toBe(1);
});

test("a later look reads nothing back unless something was said since", async () => {
  say("about the shed");
  await open();
  now += 31_000;
  await open();
  expect(reads).toBe(1);
  say("and the fence");
  now += 31_000;
  await open();
  expect(reads).toBe(2);
});

test("what was written on the website counts as said", async () => {
  say("about the shed");
  await open();
  now += 31_000;
  site.world.deps.store.say({ sessionKey: KEY, chatGuid: dmOf(ROBIN), body: "Done.", atMs: now });
  now += 31_000;
  await open();
  expect(reads).toBe(2);
});

test("what could not be sorted is read again, new or not", async () => {
  works = false;
  say("about the shed");
  await open();
  works = true;
  now += 31_000;
  await open();
  expect(reads).toBe(2);
});

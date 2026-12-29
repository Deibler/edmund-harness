/** Being done with something: what a person closes stays closed for them, and nothing is lost by it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StartData } from "../dashboard/server/chat/types.ts";
import type { SortedTopic } from "../src/topics/types.ts";
import { eraseWebsite } from "../src/webchat/erase.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, keyOf } from "./helpers/chat-world.ts";

const ROBIN = PEOPLE.operator.handle;
const SAM = PEOPLE.friend.handle;

let site: ChatSite;
let robin: string;
let sam: string;
beforeEach(() => {
  site = new ChatSite();
  robin = site.world.signIn(ROBIN).cookie;
  sam = site.world.signIn(SAM).cookie;
});
afterEach(() => site.close());

const closedFor = async (cookie: string) =>
  (await site.json<StartData>("/api/start", cookie)).closed;
const put = (cookie: string, json: unknown) => site.ask("/api/closed", { cookie, json });

describe("a task or a tile", () => {
  test("is put away for the person who did it, until they take it out again", async () => {
    expect((await put(robin, { things: ["task:a", "file:b"], closed: true })).status).toBe(200);
    expect((await closedFor(robin)).sort()).toEqual(["file:b", "task:a"]);
    expect(await closedFor(sam)).toEqual([]);
    await put(robin, { things: ["task:a"], closed: false });
    expect(await closedFor(robin)).toEqual(["file:b"]);
  });

  test("has to be named, and only so many at once", async () => {
    const refused = [
      { closed: true },
      { things: [], closed: true },
      { things: [""], closed: true },
      { things: [7], closed: true },
      { things: ["x".repeat(500)], closed: true },
      { things: Array.from({ length: 201 }, (_, i) => `task:${i}`), closed: true },
      { things: ["task:a"], closed: "yes" },
    ];
    for (const json of refused) expect((await put(robin, json)).status).toBe(400);
    expect(await closedFor(robin)).toEqual([]);
  });

  test("is forgotten with the rest of the conversation", async () => {
    await put(robin, { things: ["task:a"], closed: true });
    await put(sam, { things: ["task:b"], closed: true });
    eraseWebsite(site.world.dataDir, keyOf(ROBIN));
    const again = site.world.signIn(ROBIN).cookie;
    expect(await closedFor(again)).toEqual([]);
    expect(await closedFor(sam)).toEqual(["task:b"]);
  });
});

describe("a topic", () => {
  const FAR = Date.now() + 86_400_000;
  /** What the sorter makes of it, from words said up to `toMs`. */
  const sorted = (toMs: number, over: Partial<SortedTopic> = {}): void => {
    const { topics } = site.world.deps;
    const t: SortedTopic = {
      id: null,
      title: "Shed roof",
      summary: "The list is written.",
      area: "home",
      state: "waiting",
      facts: [],
      day: null,
      next: null,
      spans: [[1_000, toMs]],
      ...over,
    };
    topics.keep(keyOf(ROBIN), [t], { throughMs: toMs, caughtUp: true });
  };
  const first = () => site.world.deps.topics.list(keyOf(ROBIN), 1)[0]!;
  const close = (cookie: string, closed: boolean) =>
    site.ask(`/api/topics/${first().id}`, { cookie, json: { closed } });

  test("is closed only by the person it belongs to, and taken back finds it as it was", async () => {
    sorted(2_000);
    expect((await close(sam, true)).status).toBe(404);
    expect(first().state).toBe("waiting");
    expect((await close(robin, true)).status).toBe(200);
    expect(first().state).toBe("finished");
    expect((await close(robin, false)).status).toBe(200);
    expect(first().state).toBe("waiting");
  });

  test("stays closed when older words are sorted late, and opens when it is talked about again", async () => {
    sorted(2_000);
    const { id } = first();
    await close(robin, true);
    sorted(3_000, { id, spans: [[1_000, 3_000]] });
    expect(first().state).toBe("finished");
    sorted(FAR, { id, state: "open", spans: [[1_000, FAR]] });
    expect(first().state).toBe("open");
  });

  test("one the sorter thought was over can be opened as well", async () => {
    sorted(2_000, { state: "finished" });
    await close(robin, false);
    expect(first().state).toBe("open");
  });
});

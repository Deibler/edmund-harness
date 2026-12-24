/** Tasks on the site: read, closed and written in by the person they belong to, and by nobody else. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChatPage, SearchHit, StartData } from "../dashboard/server/chat/types.ts";
import { taskKey } from "../src/sessions/key.ts";
import { WebChatStore } from "../src/webchat/store.ts";
import { TaskStore } from "../src/webchat/tasks.ts";
import { sideTranscriptOf } from "../src/webchat/transcript.ts";
import type { LiveTurn } from "../src/webchat/wire.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";

const ROBIN = PEOPLE.operator.handle;
const SAM = PEOPLE.friend.handle;
const ID = "00000001-aaaa-4bbb-8ccc-dddddddddddd";
const NONE = "00000009-aaaa-4bbb-8ccc-dddddddddddd";

let site: ChatSite;
let robin: string;
let sam: string;
/** The daemon's own hold on the messages: the site hears of a change made by another. */
let daemons: WebChatStore;
let tasks: TaskStore;
beforeEach(() => {
  site = new ChatSite();
  const { chatDb, dataDir, store } = site.world.deps;
  chatDb.side = sideTranscriptOf(store);
  daemons = new WebChatStore(dataDir);
  robin = site.world.signIn(ROBIN).cookie;
  sam = site.world.signIn(SAM).cookie;
  tasks = new TaskStore(daemons.db);
});
afterEach(() => {
  daemons.close();
  site.close();
});

const say = (body: string, atMs = Date.now(), task: string | null = ID) =>
  daemons.say({
    sessionKey: task ? taskKey(keyOf(ROBIN), task) : keyOf(ROBIN),
    chatGuid: dmOf(ROBIN),
    body,
    atMs,
  });
const begin = (atMs = Date.now()) => tasks.write(keyOf(ROBIN), ID, "Shed roof", atMs);
const change = (json: unknown, cookie = robin, id = ID) =>
  site.ask(`/api/tasks/${id}`, { cookie, json });
const start = () => site.json<StartData>("/api/start", robin);

describe("a task", () => {
  test("has its own words, and the conversation does not show them", async () => {
    begin();
    say("in the conversation", 1_000, null);
    say("Ridgeline is cheapest.", 2_000);
    const page = await site.json<ChatPage>(`/api/tasks/${ID}/messages`, robin);
    expect(page.messages.map((m) => m.text)).toEqual(["Ridgeline is cheapest."]);
    const first = await start();
    expect(first.page.messages.map((m) => m.text)).toEqual(["in the conversation"]);
    expect(first.tasks).toMatchObject([
      { id: ID, title: "Shed roof", last: { from: "edmund", text: "Ridgeline is cheapest." } },
    ]);
  });

  test("is nobody else's to read, close, or find", async () => {
    begin();
    say("Ridgeline is cheapest.");
    expect((await site.ask(`/api/tasks/${ID}/messages`, { cookie: sam })).status).toBe(404);
    expect((await change({ closed: true }, sam)).status).toBe(404);
    expect((await change({ closed: true }, robin, NONE)).status).toBe(404);
    expect((await site.json<StartData>("/api/start", sam)).tasks).toEqual([]);
    const find = (cookie: string) =>
      site.json<{ items: SearchHit[] }>("/api/search?q=ridgeline", cookie);
    expect((await find(sam)).items).toEqual([]);
    expect((await find(robin)).items).toMatchObject([{ task: ID }]);
  });

  test("is new until they read it, and closed until something is written in it", async () => {
    begin(Date.now() - 5_000);
    say("Ridgeline is cheapest.");
    expect((await start()).tasks[0]).toMatchObject({ unread: true, closed: false });
    expect((await change({ seen: true })).status).toBe(200);
    expect((await start()).tasks[0]!.unread).toBe(false);
    expect((await change({ closed: true })).status).toBe(200);
    expect((await start()).tasks[0]!.closed).toBe(true);
    begin();
    expect((await start()).tasks[0]!.closed).toBe(false);
    expect((await change({ other: 1 })).status).toBe(400);
  });

  test("is written in and stopped by its id, and by nothing that is not one", async () => {
    const write = (task: unknown) =>
      site.ask("/api/messages", {
        cookie: robin,
        json: { id: "message-0001", text: "hello", files: [], task },
      });
    expect((await write(ID)).status).toBe(200);
    expect(site.daemon.submitted[0]).toMatchObject({ sessionKey: keyOf(ROBIN), task: ID });
    for (const bad of ["x", `${ID}#task:${ID}`, 4]) expect((await write(bad)).status).toBe(400);
    expect(site.daemon.submitted).toHaveLength(1);
    const stop = (task: unknown) => site.ask("/api/stop", { cookie: robin, json: { task } });
    expect((await stop(ID)).status).toBe(200);
    expect((await stop("x")).status).toBe(400);
  });
});

describe("an open page", () => {
  test("hears what is said in a task as the task's, and that its turn is over", async () => {
    begin();
    const live = await site.live("/api/live", robin);
    await live.next("link", (e) => e.up);
    const turn: LiveTurn = {
      id: "t1",
      startedMs: 1,
      replyTo: "website",
      phase: "responding",
      steps: [],
      text: "",
    };
    site.daemon.emit({ type: "turn", task: ID, turn });
    await live.next("turn", (e) => e.task === ID && e.turn !== null);
    say("Ridgeline is cheapest.");
    const heard = await live.next("messages", (e) => e.messages.length > 0);
    expect(heard).toMatchObject({ task: ID, messages: [{ text: "Ridgeline is cheapest." }] });
    // He goes away in the middle of it: no window is left showing him at work.
    site.daemon.leave();
    await live.next("turn", (e) => e.task === ID && e.turn === null);
    live.close();
  });
});

/** What a person sees on the website: their own conversation and nobody else's. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChatPage, SearchHit, StartData } from "../dashboard/server/chat/types.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";

const ROBIN = PEOPLE.operator.handle;
const SAM = PEOPLE.friend.handle;
const ALEX = PEOPLE.stranger.handle;
const GROUP = "any;+;chat000000000000001";
const START = Date.UTC(2026, 11, 1, 15);
const at = (minutes: number) => START + minutes * 60_000;

let site: ChatSite;
let robin: string;
let sam: string;
beforeEach(() => {
  site = new ChatSite();
  robin = site.world.signIn(ROBIN).cookie;
  sam = site.world.signIn(SAM).cookie;
});
afterEach(() => site.close());

const own = (cookie: string, query = "") => site.json<ChatPage>(`/api/messages${query}`, cookie);
const said = (page: ChatPage) => page.messages.map((m) => m.text);

describe("a person's own thread", () => {
  test("is their texts and the website in one order", async () => {
    const { world } = site;
    world.text(dmOf(ROBIN), { from: ROBIN, text: "from the phone", atMs: at(0) });
    const say = { sessionKey: keyOf(ROBIN), chatGuid: dmOf(ROBIN) };
    world.deps.store.say({ ...say, body: "**from** the site", atMs: at(1) });
    world.text(dmOf(ROBIN), { from: null, text: "back on the phone", atMs: at(2) });
    const start = await site.json<StartData>("/api/start", robin);
    expect(start.name).toBe("Robin");
    expect(start.page.messages.map((m) => [m.from, m.medium, m.format, m.text])).toEqual([
      ["you", "messages", "plain", "from the phone"],
      ["edmund", "website", "markdown", "**from** the site"],
      ["edmund", "messages", "plain", "back on the phone"],
    ]);
  });

  test("never holds anyone else's", async () => {
    site.world.text(dmOf(SAM), { from: SAM, text: "Sam's business", atMs: at(0) });
    const store = { sessionKey: keyOf(SAM), chatGuid: dmOf(SAM) };
    site.world.deps.store.say({ ...store, body: "for Sam only", atMs: at(1) });
    expect(said(await own(robin))).toEqual([]);
    expect(said(await own(sam))).toEqual(["Sam's business", "for Sam only"]);
    const found = await site.json<{ items: SearchHit[] }>("/api/search?q=sam", robin);
    expect(found.items).toEqual([]);
  });

  test("does not show an old way in, in the thread, a quote or a search", async () => {
    const link = "https://chat.example.com/open#abcDEF123_-ghiJKL456_-mnoPQR789_-stuVWX012_-y";
    const guid = dmOf(ROBIN);
    site.world.text(guid, { from: null, text: `Here you go: ${link}`, atMs: at(0) });
    site.world.text(guid, {
      from: null,
      text: "Go to the site and enter 5XM-42Y-J6M.",
      atMs: at(1),
    });
    // Their own words are theirs, whatever is in them.
    site.world.text(guid, { from: ROBIN, text: "part 5XM-42Y-J6M", atMs: at(2) });
    expect(said(await own(robin))).toEqual([
      "Here you go: https://chat.example.com/",
      "Go to the site and enter (code).",
      "part 5XM-42Y-J6M",
    ]);
    const found = await site.json<{ items: SearchHit[] }>("/api/search?q=enter", robin);
    expect(found.items.map((i) => i.text)).toEqual(["Go to the site and enter (code)."]);
  });

  test("reads back page by page without losing or repeating one", async () => {
    // Several share a moment, which is where a page could be cut in half.
    for (let i = 0; i < 173; i++) {
      site.world.text(dmOf(ROBIN), { from: ROBIN, text: `m${i}`, atMs: at(Math.floor(i / 4)) });
    }
    const all: string[] = [];
    let before: number | null = null;
    do {
      const page: ChatPage = await own(robin, before ? `?before=${before}` : "");
      all.unshift(...said(page));
      before = page.before;
    } while (before);
    expect(all).toEqual(Array.from({ length: 173 }, (_, i) => `m${i}`));
  });

  test("shows tapbacks, replies and unsent messages as Messages does", async () => {
    const { world } = site;
    const chat = dmOf(ROBIN);
    const asked = world.text(chat, { from: ROBIN, text: "dinner?", atMs: at(0) });
    const answer = world.text(chat, { from: null, text: "tacos", atMs: at(1), replyTo: asked });
    world.tapback(chat, answer, ROBIN, 2000, at(2));
    world.tapback(chat, asked, null, 2001, at(3));
    world.tapback(chat, asked, null, 3001, at(4));
    const gone = world.text(chat, { from: ROBIN, text: "never mind", atMs: at(5) });
    world.unsend(gone);
    world.text(chat, { from: null, text: "not sent", atMs: at(6), over: { error: 22 } });
    const { messages } = await own(robin);
    expect(messages.map((m) => m.text)).toEqual(["dinner?", "tacos"]);
    expect(messages[0]!.reactions).toEqual([]);
    expect(messages[1]!.reactions).toEqual([{ label: "❤️", mine: true }]);
    expect(messages[1]!.replyTo).toEqual({ from: "you", text: "dinner?" });
  });

  test("a search result opens on what was said around it", async () => {
    for (let i = 0; i < 80; i++) {
      site.world.text(dmOf(ROBIN), { from: ROBIN, text: `line ${i}`, atMs: at(i) });
    }
    const { items } = await site.json<{ items: SearchHit[] }>("/api/search?q=line 40", robin);
    expect(items.map((i) => i.text)).toEqual(["line 40"]);
    const around = said(await own(robin, `?around=${items[0]!.atMs}`));
    expect(around).toEqual(Array.from({ length: 30 }, (_, i) => `line ${26 + i}`));
  });
});

describe("group chats", () => {
  test("are nowhere on the site, for anyone in them", async () => {
    const { world } = site;
    world.chat(GROUP, [ROBIN, ALEX], "Lake trip");
    world.text(GROUP, { from: ALEX, text: "who has the tent", atMs: at(0) });
    const mine = world.text(GROUP, { from: ROBIN, text: "me, the tent", atMs: at(1) });
    const row = world.messages.query("SELECT ROWID AS id FROM message WHERE guid = ?").get(mine);
    const file = world.attach(
      (row as { id: number }).id,
      `${world.dir}/Attachments/t.png`,
      "t.png",
    );
    expect(JSON.stringify(await site.json("/api/start", robin))).not.toContain("tent");
    expect(said(await own(robin, `?around=${at(1)}`))).toEqual([]);
    const { items } = await site.json<{ items: SearchHit[] }>("/api/search?q=tent", robin);
    expect(items).toEqual([]);
    expect((await site.ask(`/files/text/${file}`, { cookie: robin })).status).toBe(404);
  });
});

describe("the first visit", () => {
  test("is shown around once, on whichever browser that was", async () => {
    const welcomed = async (cookie: string) =>
      (await site.json<StartData>("/api/start", cookie)).welcomed;
    expect(await welcomed(robin)).toBe(false);
    await site.ask("/api/welcomed", { cookie: robin, json: {} });
    expect(await welcomed(robin)).toBe(true);
    expect(await welcomed(site.world.signIn(ROBIN).cookie)).toBe(true);
    expect(await welcomed(sam)).toBe(false);
  });
});

describe("writing", () => {
  test("a message goes to the sender's own session, whatever the request says", async () => {
    const res = await site.ask("/api/messages", {
      cookie: sam,
      json: { id: "message-0001", text: "hello", files: [], sessionKey: keyOf(ROBIN) },
    });
    expect(res.status).toBe(200);
    expect(site.daemon.submitted).toEqual([
      {
        sessionKey: keyOf(SAM),
        task: null,
        clientId: "message-0001",
        text: "hello",
        files: [],
        about: null,
      },
    ]);
  });
});

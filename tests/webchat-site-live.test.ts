/** An open page: told what changed, in an order that never blinks, and only while signed in. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { LiveTurn } from "../src/webchat/wire.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const ROBIN = PEOPLE.operator.handle;
const CHAT = dmOf(ROBIN);

let site: ChatSite;
let cookie: string;
beforeEach(() => {
  site = new ChatSite();
  cookie = site.world.signIn(ROBIN).cookie;
});
afterEach(() => site.close());

const turn = (over: Partial<LiveTurn> = {}): LiveTurn => ({
  id: "t1",
  startedMs: 1,
  replyTo: "website",
  phase: "responding",
  steps: [],
  text: "",
  ...over,
});
const watch = () => site.live("/api/live", cookie);

describe("an open page", () => {
  test("starts from where the conversation is, then hears each new text", async () => {
    site.world.text(CHAT, { from: ROBIN, text: "earlier", atMs: Date.now() - 1_000 });
    const live = await watch();
    const { page } = await live.next("page");
    expect(page.messages.map((m) => m.text)).toEqual(["earlier"]);
    await live.next("link", (e) => e.up);
    site.world.text(CHAT, { from: null, text: "a new one", atMs: Date.now() });
    const { messages } = await live.next("messages");
    expect(messages.map((m) => m.text)).toEqual(["a new one"]);
    live.close();
  });

  test("hears a tapback on, and the unsending of, a message it has", async () => {
    const kept = site.world.text(CHAT, { from: null, text: "kept", atMs: Date.now() - 3_000 });
    const gone = site.world.text(CHAT, { from: ROBIN, text: "oops", atMs: Date.now() - 2_000 });
    const live = await watch();
    await live.next("page");
    site.world.tapback(CHAT, kept, ROBIN, 2000, Date.now());
    const changed = await live.next("messages", (e) => e.messages.length > 0);
    expect(changed.messages).toMatchObject([{ id: kept, reactions: [{ mine: true }] }]);
    site.world.unsend(gone);
    expect((await live.next("messages", (e) => e.gone.length > 0)).gone).toEqual([gone]);
    live.close();
  });

  test("is given the finished message before the running one is taken away", async () => {
    const live = await watch();
    await live.next("link", (e) => e.up);
    site.daemon.emit({ type: "turn", turn: turn() });
    site.daemon.emit({ type: "text", id: "t1", from: 0, text: "It is done." });
    await live.next("text");
    const say = { sessionKey: keyOf(ROBIN), chatGuid: CHAT };
    site.world.deps.store.say({ ...say, body: "It is done." });
    site.daemon.emit({ type: "text", id: "t1", from: 0, text: "" });
    site.daemon.emit({ type: "turn", turn: null });
    await live.next("turn", (e) => e.turn === null);
    const order = live.seen.map((e) => e.type);
    expect(order.slice(order.indexOf("text"))).toEqual(["text", "messages", "text", "turn"]);
    live.close();
  });

  test("is told when Edmund is not there", async () => {
    site.daemon.up = false;
    const live = await watch();
    await live.next("link", (e) => !e.up);
    site.daemon.up = true;
    await live.next("link", (e) => e.up);
    live.close();
  });

  test("ends within seconds of being signed out", async () => {
    const live = await watch();
    await live.next("page");
    site.world.deps.access.signOut(keyOf(ROBIN));
    await live.next("signed-out");
    await live.ended();
    const count = live.seen.length;
    site.world.text(CHAT, { from: null, text: "after", atMs: Date.now() });
    await Bun.sleep(600);
    expect(live.seen).toHaveLength(count);
  });
});

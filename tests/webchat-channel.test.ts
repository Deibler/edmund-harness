/**
 * The website as a way into a person's own conversation: what is let in, where
 * the reply goes, what the page is told while a turn runs, and what a restart
 * leaves behind.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deliverReply, setWebsiteDeliverer } from "../src/channels/deliver.ts";
import { buildEnvelope } from "../src/channels/envelope.ts";
import { midTurnNote } from "../src/claude/mid-turn.ts";
import { ConfigSchema } from "../src/config/config.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { EchoCache } from "../src/sessions/echo-cache.ts";
import { outsideAsides } from "../src/util/aside.ts";
import { mayUseWebsite, siteOrigin } from "../src/webchat/admission.ts";
import { WebChannel } from "../src/webchat/channel.ts";
import { DoorClient, openDoor } from "../src/webchat/door.ts";
import { keepFile, plainFileName } from "../src/webchat/files.ts";
import { mediumWhileRunning } from "../src/webchat/note.ts";
import { PastTurns } from "../src/webchat/past-turns.ts";
import { WEB_SERVICE, joinWebTurn, repliesOnWebsite, webTurnOf } from "../src/webchat/session.ts";
import type { LiveEvent } from "../src/webchat/wire.ts";
import { inItsOwnTime } from "./helpers/clock.ts";
import { until } from "./helpers/wait.ts";

inItsOwnTime();

const HANDLE = "+15550100001";
const KEY = `imessage:dm:${HANDLE}`;
const GUID = `any;-;${HANDLE}`;

let dataDir: string;
let channel: WebChannel;
let handed: InboundMessage[];
let stopped: string[];
let hidden: string | null;
/** The person was taken off the site. */
let removed: boolean;

function open(): WebChannel {
  return new WebChannel({
    dataDir,
    maxMessageChars: 100,
    admits: (key) => key === KEY && !removed,
    chatGuidFor: () => GUID,
    deliver: (_key, msg) => handed.push(msg),
    interrupt: (key) => stopped.push(key) > 0,
    presentable: (_key, text, unchecked) => (hidden && unchecked.includes(hidden) ? null : text),
    notHere: (_key, text) => (text === "LOCKDOWN" ? "Text it instead." : null),
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "webchat-"));
  handed = [];
  stopped = [];
  hidden = null;
  removed = false;
  channel = open();
});
afterEach(() => {
  setWebsiteDeliverer(null);
  channel.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const text = (over: Partial<InboundMessage> = {}): InboundMessage => ({
  rowId: 4_812_000,
  msgGuid: "im-1",
  chatIdentifier: HANDLE,
  chatGuid: GUID,
  isGroup: false,
  fromHandle: HANDLE,
  fromMe: false,
  text: "hi",
  timestampMs: 1_700_000_000_000,
  attachments: [],
  attachmentTranscripts: {},
  service: "iMessage",
  replyToGuid: null,
  ...over,
});
const web = (over: Partial<InboundMessage> = {}) =>
  text({ rowId: -5, msgGuid: "web-1", service: WEB_SERVICE, ...over });
const write = (body: string, clientId = body) =>
  channel.submit({ sessionKey: KEY, task: null, clientId, text: body, files: [] });

describe("a message written on the website", () => {
  test("enters the person's own session, in their real chat", () => {
    expect(write("hello").ok).toBe(true);
    expect(handed).toHaveLength(1);
    expect(handed[0]).toMatchObject({
      chatGuid: GUID,
      fromHandle: HANDLE,
      service: WEB_SERVICE,
      text: "hello",
      isGroup: false,
    });
    // chat.db's rows are positive, and the ack cursor clears everything below one.
    expect(handed[0]!.rowId).toBeLessThan(0);
  });

  test("sent twice by a browser that lost its connection is answered once", () => {
    const first = write("hello", "c1");
    const again = write("hello", "c1");
    expect(again).toEqual(first);
    expect(handed).toHaveLength(1);
  });

  test("is refused for a conversation the site is not open to", () => {
    const res = channel.submit({
      sessionKey: "imessage:dm:+15550100009",
      task: null,
      clientId: "c",
      text: "hi",
      files: [],
    });
    expect(res).toMatchObject({ ok: false, status: 403 });
    expect(handed).toHaveLength(0);
  });

  test("is refused when empty, too long, or carrying a file from elsewhere", () => {
    expect(write("   ")).toMatchObject({ ok: false, status: 400 });
    expect(write("x".repeat(101))).toMatchObject({ ok: false, status: 413 });
    const stray = { path: "/etc/hosts", name: "hosts", bytes: 1 };
    expect(
      channel.submit({ sessionKey: KEY, task: null, clientId: "f", text: "see", files: [stray] }),
    ).toMatchObject({ ok: false, status: 400 });
    // A path that starts in the conversation's own folder and climbs out of it.
    const source = join(dataDir, "plan.txt");
    writeFileSync(source, "one");
    const own = dirname(dirname(keepFile(dataDir, KEY, source).path));
    const up = { path: `${own}/../../state.db`, name: "x", bytes: 1 };
    expect(
      channel.submit({ sessionKey: KEY, task: null, clientId: "g", text: "see", files: [up] }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(handed).toHaveLength(0);
  });

  test("that belongs in Messages is refused with why, and is not kept", () => {
    expect(write("LOCKDOWN")).toMatchObject({ ok: false, status: 409, error: "Text it instead." });
    expect(handed).toHaveLength(0);
    expect(channel.store.page(KEY, Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
  });

  test("may carry a file kept for this conversation, by its path", () => {
    const source = join(dataDir, "plan.txt");
    writeFileSync(source, "one");
    const kept = keepFile(dataDir, KEY, source);
    writeFileSync(source, "two");
    expect(
      channel.submit({ sessionKey: KEY, task: null, clientId: "f", text: "", files: [kept] }).ok,
    ).toBe(true);
    expect(handed[0]!.attachments).toEqual([kept.path]);
    expect(statSync(kept.path).size).toBe(3);
  });
});

describe("where the reply goes", () => {
  test("a turn of website messages is answered there; a text in it makes it a text", () => {
    expect(repliesOnWebsite(webTurnOf([web()]))).toBe(true);
    expect(webTurnOf([text()])).toBeUndefined();
    expect(repliesOnWebsite(webTurnOf([web(), text()]))).toBe(false);
    // Folded in later, from either side.
    expect(repliesOnWebsite(joinWebTurn(webTurnOf([web()]), [web()], true))).toBe(true);
    expect(repliesOnWebsite(joinWebTurn(webTurnOf([web()]), [text()], true))).toBe(false);
    expect(repliesOnWebsite(joinWebTurn(undefined, [web()], true))).toBe(false);
  });

  test("the reply is put on the website with its Markdown, and nothing is texted", async () => {
    setWebsiteDeliverer((key, markdown) => channel.reply(key, markdown));
    const res = await deliverReply(
      { to: HANDLE, isGroup: false, chatGuid: GUID, text: "**Done**\n\n- one", website: KEY },
      ConfigSchema.parse(BASE),
      new EchoCache(),
    );
    expect(res).toMatchObject({ sent: 1, medium: "website" });
    expect(channel.store.page(KEY, Number.MAX_SAFE_INTEGER, 10).map((m) => m.body)).toEqual([
      "**Done**\n\n- one",
    ]);
  });

  test("a chosen silence is not put on the website", async () => {
    setWebsiteDeliverer((key, markdown) => channel.reply(key, markdown));
    const res = await deliverReply(
      { to: HANDLE, isGroup: false, chatGuid: GUID, text: "KEEP_QUIET", website: KEY },
      ConfigSchema.parse(BASE),
      new EchoCache(),
    );
    expect(res.silenced).toBe(true);
    expect(channel.store.page(KEY, Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
  });
});

describe("while a turn runs", () => {
  const door = () => new DoorClient(dataDir);

  test("the tool server knows where to send, and stops knowing when it ends", async () => {
    let during: string | null = null;
    const run = channel.track(async () => {
      during = channel.store.openTurnFor(KEY);
    });
    await run(KEY, [web()]);
    expect(during as string | null).toBe(GUID);
    expect(channel.store.openTurnFor(KEY)).toBeNull();
    await run(KEY, [text()]);
    expect(during).toBeNull();
  });

  test("a text folded in moves the rest of the turn to Messages, and back out", async () => {
    const seen: (string | null)[] = [];
    await channel.track(async () => {
      const turn = webTurnOf([web()]);
      channel.joined(KEY, joinWebTurn(turn, [text()], true));
      seen.push(channel.store.openTurnFor(KEY));
      channel.joined(KEY, turn);
      seen.push(channel.store.openTurnFor(KEY));
    })(KEY, [web()]);
    expect(seen).toEqual([null, GUID]);
  });

  test("the page is told of the turn, its steps and its words, then its end", async () => {
    const got = collect(door());
    await got.ready;
    await channel.track(async () => {
      channel.activity(KEY, "working", "searching the web");
      channel.activity(KEY, "responding");
      channel.text(KEY, "Here is what I ");
      await Bun.sleep(80);
      channel.text(KEY, "found today ");
      await Bun.sleep(80);
    })(KEY, [web()]);
    await turnIsOver(got);
    got.stop();
    const kinds = got.events.map((e) => e.type);
    expect(kinds[0]).toBe("turn");
    const over = got.events.at(-1);
    expect(over).toMatchObject({ type: "turn", turn: null });
    const ended = over?.type === "turn" ? over.ended : undefined;
    expect(ended?.steps.map((s) => s.label)).toEqual(["searching the web"]);
    // Kept, so that a page opened later puts them where they happened.
    expect(new PastTurns(channel.store.db).between(KEY, 0, Date.now())).toEqual([ended!]);
    let shown = "";
    for (const e of got.events)
      if (e.type === "text" && e.text) shown = shown.slice(0, e.from) + e.text;
    expect(shown).toBe("Here is what I found today ");
    const steps = got.events.flatMap((e) => (e.type === "turn" && e.turn ? e.turn.steps : []));
    expect(steps.some((s) => s.label === "searching the web" && s.endedMs !== null)).toBe(true);
  });

  test("a word still being written is held back, and a secret is never shown", async () => {
    hidden = "hunter2-secret";
    const got = collect(door());
    await got.ready;
    await channel.track(async () => {
      channel.text(KEY, "the key is hunter2-se");
      await Bun.sleep(80);
      channel.text(KEY, "cret and more words ");
      await Bun.sleep(80);
      channel.text(KEY, `${"and so on ".repeat(6)}after it `);
      await Bun.sleep(80);
    })(KEY, [web()]);
    await turnIsOver(got);
    got.stop();
    const all = got.events.map((e) => (e.type === "text" ? e.text : "")).join("");
    expect(all).toContain("the key is ");
    expect(all).not.toContain("hunter2");
    expect(all).not.toContain("after it");
  });

  test("words of a turn answering by text are not shown as they are written", async () => {
    const got = collect(door());
    await got.ready;
    await channel.track(async () => {
      channel.text(KEY, "on my way ");
      await Bun.sleep(80);
    })(KEY, [text()]);
    // One that is shown, so that the page has everything sent before it.
    await channel.track(async () => {})(KEY, [web()]);
    await turnIsOver(got);
    got.stop();
    expect(got.events.filter((e) => e.type === "text")).toEqual([]);
  });
});

describe("a finished job's reply", () => {
  test("goes to the website only while they are there and last wrote from there", async () => {
    expect(channel.wakeUp(KEY, true).here).toBe(false);
    write("build it");
    const got = collect(new DoorClient(dataDir));
    await got.ready;
    const there = channel.wakeUp(KEY, true);
    expect(there.here).toBe(true);
    // Nobody is waiting for its words, and he may decide to send none.
    channel.text(KEY, "Nothing worth saying. KEEP_QUIET ");
    await Bun.sleep(80);
    there.end();
    await turnIsOver(got);
    expect(got.events.filter((e) => e.type === "text")).toEqual([]);
    // A reminder is not an answer to anything they asked here.
    expect(channel.wakeUp(KEY, false).here).toBe(false);
    channel.textArrived(KEY, Date.now() + 1);
    expect(channel.wakeUp(KEY, true).here).toBe(false);
    got.stop();
  });
});

describe("a restart", () => {
  test("answers what was waiting, once, and leaves no turn open", async () => {
    write("answered");
    write("waiting");
    await channel.track(async () => {})(KEY, [handed[0]!]);
    channel.store.openTurn(KEY, GUID);
    channel.close();

    handed = [];
    channel = open();
    expect(channel.store.openTurnFor(KEY)).toBeNull();
    channel.replayQueued();
    expect(handed.map((m) => m.text)).toEqual(["waiting"]);
    channel.seen([handed[0]!.msgGuid]);
    handed = [];
    channel.replayQueued();
    expect(handed).toEqual([]);
  });

  test("does not answer someone taken off the site since they wrote", () => {
    write("hello");
    channel.close();
    handed = [];
    removed = true;
    channel = open();
    channel.replayQueued();
    expect(handed).toEqual([]);
    // Nor at a later start, should they be let back in.
    expect(channel.store.queued(0)).toEqual([]);
  });

  test("a turn that throws leaves its message to be answered", async () => {
    write("hello");
    const run = channel.track(async () => {
      throw new Error("cut off");
    });
    await expect(run(KEY, [handed[0]!])).rejects.toThrow("cut off");
    expect(channel.store.queued(0).map((m) => m.body)).toEqual(["hello"]);
    expect(channel.store.openTurnFor(KEY)).toBeNull();
  });
});

describe("the door", () => {
  test("answers only the holder of its key, and shuts with the daemon", async () => {
    const file = join(dataDir, "run", "webchat-door.json");
    const { port } = JSON.parse(await Bun.file(file).text()) as { port: number };
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const res = await fetch(`http://127.0.0.1:${port}/submit`, {
      method: "POST",
      headers: { "x-edmund-door": "wrong" },
      body: JSON.stringify({ sessionKey: KEY, clientId: "x", text: "hi", files: [] }),
    });
    expect(res.status).toBe(403);
    expect(handed).toHaveLength(0);

    const door = new DoorClient(dataDir);
    expect(await door.submit({ sessionKey: KEY, clientId: "x", text: "hi", files: [] })).toEqual({
      ok: true,
      id: handed[0]!.msgGuid,
    });
    expect(await door.stop(KEY)).toBe(true);
    expect(stopped).toEqual([KEY]);

    channel.close();
    expect(existsSync(file)).toBe(false);
    expect(
      await door.submit({ sessionKey: KEY, clientId: "y", text: "hi", files: [] }),
    ).toMatchObject({ ok: false, status: 503 });
  });
});

describe("a page's line to the daemon", () => {
  test("is let go when the page is gone, and an event for it ends nothing", async () => {
    let tell: ((event: LiveEvent) => void) | null = null;
    let followed = 0;
    const door = openDoor(join(dataDir, "door"), {
      submit: () => ({ ok: true, id: "x" }),
      stop: () => false,
      signedIn: () => {},
      follow: (_key, listener) => {
        tell = listener;
        followed++;
        return () => followed--;
      },
    });
    try {
      const ending = new AbortController();
      const opening = new DoorClient(join(dataDir, "door")).live(KEY, ending.signal);
      await until(() => tell !== null && tell !== undefined);
      // The answer begins with the first event.
      tell!({ type: "idle" } as unknown as LiveEvent);
      const reader = (await opening)!.getReader();
      expect((await reader.read()).done).toBe(false);
      ending.abort();
      await until(() => followed === 0);
      expect(followed).toBe(0);
      // Thrown from the heartbeat's timer, this would end the daemon.
      expect(() => tell!({ type: "idle" } as unknown as LiveEvent)).not.toThrow();
    } finally {
      door.close();
    }
  });
});

describe("what the model is told", () => {
  const envelope = (messages: InboundMessage[]) =>
    buildEnvelope({ messages, senderLabel: "Sam Rivera", lastInboundMs: null, isGroup: false });

  test("a website turn is named, and how to text them from it", () => {
    const out = envelope([web({ text: "text me the address" })]);
    expect(outsideAsides(out)).toStartWith("[Website · DM · ");
    expect(out).toContain('where: "messages"');
    expect(out).not.toContain("[iMessage");
  });

  test("a mixed turn marks each message; a turn of texts says nothing of it", () => {
    const mixed = envelope([text({ text: "one" }), web({ text: "two" })]);
    expect(outsideAsides(mixed)).toStartWith("[iMessage · DM · ");
    expect(mixed).toMatch(/\[Website · [^\]]+\] two/);
    expect(mixed).toMatch(/\[iMessage · [^\]]+\] one/);
    expect(envelope([text()])).not.toContain("ebsite");
  });

  test("a message shown mid-turn says how it came only when that is not the turn's own", () => {
    expect(mediumWhileRunning(web(), true)).toBeNull();
    expect(mediumWhileRunning(text(), false)).toBeNull();
    const note = midTurnNote(text(), "Sam", false, null, mediumWhileRunning(text(), true));
    expect(note).toContain('Sam (by text: answer with where: "messages") · ');
  });
});

const BASE = {
  self: { handles: [] },
  allowlist: { dm: [HANDLE] },
  identity: {},
  outbound: { mode: "*" },
  webchat: { enabled: true, origin: "https://chat.example.com/" },
};

describe("who may use it", () => {
  const config = (over: Record<string, unknown> = {}) => ConfigSchema.parse({ ...BASE, ...over });

  test("an allowlisted person's own iMessage DM, and nothing else", () => {
    expect(mayUseWebsite(config(), KEY)).toBe(true);
    expect(mayUseWebsite(config(), "imessage:dm:+15550100009")).toBe(false);
    expect(mayUseWebsite(config(), "imessage:group:chat-family")).toBe(false);
    expect(mayUseWebsite(config(), `sms:dm:${HANDLE}`)).toBe(false);
    expect(mayUseWebsite(config(), `orch:main:dm:${HANDLE}`)).toBe(false);
    expect(mayUseWebsite(config({ webchat: { enabled: false } }), KEY)).toBe(false);
    expect(mayUseWebsite(config({ webchat: { enabled: true, tiers: [] } }), KEY)).toBe(false);
  });

  test("the address must be https, except on this machine", () => {
    const at = (origin: string) => siteOrigin(config({ webchat: { enabled: true, origin } }));
    expect(at("https://chat.example.com/x")).toBe("https://chat.example.com");
    expect(at("http://localhost:4750")).toBe("http://localhost:4750");
    expect(at("http://chat.example.com")).toBeNull();
    expect(at("")).toBeNull();
  });
});

test("a file's name is one plain path segment whatever it was called", () => {
  expect(plainFileName("../../etc/passwd")).toBe("passwd");
  expect(plainFileName("a\\b\\plan.pdf")).toBe("plan.pdf");
  expect(plainFileName("..")).toBe("file");
  expect(plainFileName("photo\u202Egpj.exe")).toBe("photogpj.exe");
  expect(plainFileName(`${"x".repeat(300)}.jpeg`)).toHaveLength(120);
});

/** Follow the conversation through the door, as the site's server does. */
/** The page has been told that the turn is over, and so of everything before it. */
const turnIsOver = (got: { events: LiveEvent[] }) =>
  until(() => {
    const last = got.events.at(-1);
    return last?.type === "turn" && last.turn === null && last.ended !== undefined;
  });

function collect(door: DoorClient) {
  const events: LiveEvent[] = [];
  const abort = new AbortController();
  let first = () => {};
  const ready = new Promise<void>((resolve) => {
    first = resolve;
  });
  void (async () => {
    const stream = await door.live(KEY, abort.signal);
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of stream!) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (line) events.push(JSON.parse(line) as LiveEvent);
      first();
    }
  })().catch(() => {});
  return { events, ready, stop: () => abort.abort() };
}

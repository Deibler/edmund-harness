/**
 * A task someone opens on the website: a thread of its own with the same
 * person. What is theirs is the same in it, what is said in it stays in it,
 * and the conversation is told of it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agents/store.ts";
import type { InboundMessage } from "../src/imessage/types.ts";
import { sandboxDir } from "../src/persona/sandbox.ts";
import {
  chatIdFromKey,
  conversationKey,
  isWithin,
  profileIdFromKey,
  taskKey,
  taskOf,
  threadFromEnv,
} from "../src/sessions/key.ts";
import { StateStore } from "../src/sessions/store.ts";
import { WebChannel } from "../src/webchat/channel.ts";
import { DoorClient } from "../src/webchat/door.ts";
import { eraseWebsite } from "../src/webchat/erase.ts";
import { WEB_SERVICE } from "../src/webchat/session.ts";
import { TaskStore } from "../src/webchat/tasks.ts";
import { sideTranscriptOf } from "../src/webchat/transcript.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const HANDLE = "+15550100001";
const KEY = `imessage:dm:${HANDLE}`;
const OTHER = "imessage:dm:+15550100002";
const GUID = `any;-;${HANDLE}`;
const id = (n: number) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;
const long = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-dddddddddddd`;
const ROOF = taskKey(KEY, id(1));

let dataDir: string;
let channel: WebChannel;
let handed: Array<{ key: string; msg: InboundMessage }>;
let stopped: string[];
let asked: string[];
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "webchat-tasks-"));
  handed = [];
  stopped = [];
  asked = [];
  channel = open();
});

function open(): WebChannel {
  return new WebChannel({
    dataDir,
    maxMessageChars: 1_000,
    admits: (key) => key.startsWith("imessage:dm:+1555010000"),
    chatGuidFor: (key) => (key === KEY ? GUID : undefined),
    deliver: (key, msg) => {
      if (msg.text === "cannot be handed over") throw new Error("disk full");
      handed.push({ key, msg });
    },
    interrupt: (key) => stopped.push(key) > 0,
    presentable: (_key, text) => text,
    askPlain: async ({ input }) => {
      asked.push(input);
      return '"Shed roof."\n';
    },
  });
}
afterEach(() => {
  channel.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const write = (text: string, task: string | null = id(1), sessionKey = KEY) =>
  channel.submit({ sessionKey, task, clientId: crypto.randomUUID(), text, files: [] });
/** Run the turn the last message started, and answer it. */
async function answer(text: string): Promise<void> {
  const { key, msg } = handed.at(-1)!;
  await channel.track(async () => channel.reply(key, text))(key, [msg]);
}
const keepSession = (state: StateStore, sessionKey: string) =>
  state.upsertSession({
    sessionKey,
    claudeSessionId: crypto.randomUUID(),
    chatGuid: GUID,
    isGroup: false,
    lastInboundMs: 1,
    lastOutboundMs: 1,
  });
const said = (key: string) =>
  channel.store.page(key, Number.MAX_SAFE_INTEGER, 50).map((m) => m.body);

describe("the key of a task", () => {
  test("is the same person's, for everything that is about the person", () => {
    expect(conversationKey(ROOF)).toBe(KEY);
    expect(taskOf(ROOF)).toBe(id(1));
    expect(taskOf(KEY)).toBeNull();
    expect(chatIdFromKey(ROOF)).toBe(HANDLE);
    expect(profileIdFromKey(ROOF)).toBe(profileIdFromKey(KEY));
    expect(sandboxDir(ROOF)).toBe(sandboxDir(KEY));
  });

  test("reaches a worker's own processes, and only a worker of a task", () => {
    const env = { EDMUND_SESSION_KEY: KEY };
    expect(threadFromEnv({ ...env, EDMUND_TASK: id(1) })).toBe(ROOF);
    expect(threadFromEnv({ ...env, EDMUND_TASK: "" })).toBe(KEY);
  });

  test("is within its conversation, and the conversation is not within it", () => {
    expect(isWithin(ROOF, KEY)).toBe(true);
    expect(isWithin(KEY, ROOF)).toBe(false);
    expect(isWithin(taskKey(OTHER, id(1)), KEY)).toBe(false);
  });

  test("never makes a conversation of its own in a list of them", () => {
    const state = new StateStore(dataDir);
    for (const key of [KEY, ROOF]) keepSession(state, key);
    expect(state.listSessions().map((s) => s.sessionKey)).toEqual([KEY]);
    state.close();
  });

  test("lets the conversation see its agents, and a task only its own", () => {
    const agents = new AgentStore(dataDir);
    const start = (parentSessionKey: string) =>
      agents.create(
        { parentSessionKey, task: "Look.", role: "scout" },
        { sandboxPath: dataDir, resultPath: join(dataDir, "r"), logPath: join(dataDir, "l") },
      ).id;
    const [mine, roofs] = [start(KEY), start(ROOF)];
    start(OTHER);
    // Someone whose address begins with theirs.
    start(`${KEY}9`);
    const within = (key: string) => agents.list({ within: key }).map((a) => a.id);
    expect(within(KEY).sort()).toEqual([mine, roofs].sort());
    expect(within(ROOF)).toEqual([roofs]);
    agents.close();
  });
});

describe("a message in a task", () => {
  test("goes to a session of its own, in the person's real chat", () => {
    expect(write("Price the shingles").ok).toBe(true);
    expect(handed).toMatchObject([
      {
        key: ROOF,
        msg: {
          chatGuid: GUID,
          fromHandle: HANDLE,
          service: WEB_SERVICE,
          about: { kind: "task", id: id(1), title: "Price the shingles" },
        },
      },
    ]);
  });

  test("is not in the conversation, for a reader of either", async () => {
    write("hello", null);
    write("Price the shingles");
    await answer("Ridgeline is cheapest.");
    expect(said(KEY)).toEqual(["hello"]);
    expect(said(ROOF)).toEqual(["Price the shingles", "Ridgeline is cheapest."]);
    const read = (reader?: string) =>
      sideTranscriptOf(channel.store, reader)
        .before(GUID, Number.MAX_SAFE_INTEGER, 50)
        .map((l) => l.text);
    // What approves a print reads this one: a yes said in a task is not in it.
    expect(read()).toEqual(["hello"]);
    expect(read(ROOF)).toEqual(["hello", "Price the shingles", "Ridgeline is cheapest."]);
    expect(read(taskKey(KEY, id(2)))).toEqual(["hello"]);
  });

  test("is refused in someone else's task, and in one that could not be", () => {
    write("mine");
    expect(write("mine too", id(1), OTHER)).toMatchObject({ ok: false, status: 404 });
    expect(write("x", "../state")).toMatchObject({ ok: false, status: 404 });
    expect(handed).toHaveLength(1);
  });

  test("waits when he is at work in four others, and goes on in one of those", async () => {
    const ends: Array<() => void> = [];
    const running = [1, 2, 3, 4].map((n) => {
      write(`thing ${n}`, id(n));
      const { key, msg } = handed.at(-1)!;
      return channel.track(() => new Promise<void>((end) => ends.push(end)))(key, [msg]);
    });
    expect(write("a fifth", id(5))).toMatchObject({ ok: false, status: 429 });
    expect(write("one more thing", id(2)).ok).toBe(true);
    // The conversation is never held up by them.
    expect(write("hello", null).ok).toBe(true);
    expect(write("theirs", id(6), OTHER).ok).toBe(true);
    for (const end of ends) end();
    await Promise.all(running);
    expect(write("a fifth", id(5)).ok).toBe(true);
  });

  test("holds its place from the send until its turn is over, however that goes", async () => {
    const sent = Array.from({ length: 12 }, (_, n) => write(`thing ${n}`, long(n)));
    expect(sent.map((r) => r.ok)).toEqual(sent.map((_, n) => n < 4));
    const [first, second] = handed as [(typeof handed)[0], (typeof handed)[0]];
    // One more in a task that has its place, answered by the same turn.
    write("and this", long(0));
    const joined = handed.at(-1)!;
    await channel.track(async () => {})(first.key, [first.msg]);
    expect(write("a fifth", id(5))).toMatchObject({ ok: false, status: 429 });
    await channel.track(async () => {})(first.key, [joined.msg]);
    expect(write("a fifth", id(5)).ok).toBe(true);
    const cutOff = channel.track(() => Promise.reject(new Error("cut off")));
    await expect(cutOff(second.key, [second.msg])).rejects.toThrow("cut off");
    expect(() => write("cannot be handed over", id(6))).toThrow("disk full");
    expect(write("a sixth", id(7)).ok).toBe(true);
    expect(write("a seventh", id(8))).toMatchObject({ ok: false, status: 429 });
  });

  test("gets its place back after a restart, and gives it up after that", async () => {
    for (const n of [1, 2, 3, 4]) write(`thing ${n}`, id(n));
    channel.close();
    channel = open();
    expect(write("a fifth", id(5)).ok).toBe(true);
    await channel.track(async () => {})(handed.at(-1)!.key, [handed.at(-1)!.msg]);
    handed = [];
    channel.replayQueued();
    expect(handed).toHaveLength(4);
    expect(write("a sixth", id(6))).toMatchObject({ ok: false, status: 429 });
    for (const { key, msg } of [...handed]) await channel.track(async () => {})(key, [msg]);
    for (const n of [5, 6, 7, 8]) expect(write(`thing ${n}`, id(n)).ok).toBe(true);
  });

  test("waits, in other words, when he is at work in as many as this machine takes", () => {
    const person = (n: number) => `imessage:dm:+1555010000${n}`;
    const four = (n: number) => [1, 2, 3, 4].map((t) => write("x", long(n * 10 + t), person(n)));
    expect([...four(1), ...four(2)].every((r) => r.ok)).toBe(true);
    const refused = write("x", long(99), person(3));
    expect(refused).toMatchObject({ ok: false, status: 429 });
    expect(refused.ok ? "" : refused.error).toContain("in a few minutes");
    // Their conversations go on, and so does a task that has its place.
    expect(write("hello", null, person(3)).ok).toBe(true);
    expect(write("more", long(11), person(1)).ok).toBe(true);
  });

  test("a stop reaches that task and nothing beside it", async () => {
    write("Price the shingles");
    const door = new DoorClient(dataDir);
    await door.stop(KEY, id(1));
    await door.stop(KEY, null);
    expect(stopped).toEqual([ROOF, KEY]);
  });
});

describe("a task is known by", () => {
  test("its first words, then a name, asked for once", async () => {
    write("Could you price the shingles for the shed before Saturday");
    expect(channel.newsOfTasks(KEY, false)).toContain('"Could you price the shingles');
    await answer("Ridgeline is cheapest.");
    await Bun.sleep(5);
    write("And the nails?");
    expect(handed.at(-1)!.msg.about?.title).toBe("Shed roof");
    await answer("Those too.");
    await Bun.sleep(5);
    expect(asked).toHaveLength(1);
  });
});

describe("the conversation", () => {
  test("is told what happened in a task, once, and a task nothing of the others", async () => {
    write("Price the shingles");
    await answer("Ridgeline is cheapest.");
    expect(channel.newsOfTasks(ROOF, true)).toBeNull();
    const news = channel.newsOfTasks(KEY, false)!;
    expect(news).toContain('They wrote "Price the shingles".');
    expect(news).toContain('You answered "Ridgeline is cheapest.".');
    expect(channel.newsOfTasks(KEY, false)).toBeNull();
    write("And the nails?");
    expect(channel.newsOfTasks(KEY, false)).toContain("You have not answered it yet.");
    // With nothing before it, it is told what is open.
    expect(channel.newsOfTasks(KEY, true)).toContain("Tasks open with this person");
    expect(channel.newsOfTasks(OTHER, true)).toBeNull();
  });

  test("a task that wakes answers in its window, and says whether anyone is there", async () => {
    write("Price the shingles");
    const woken = channel.wakeUp(ROOF, true);
    expect(woken.here).toBe(true);
    expect(woken.note).toContain("do not have the site open now");
    woken.end();
    expect(channel.wakeUp(KEY, false)).toMatchObject({ here: false, note: null });
  });

  test("erased, takes its tasks and their sessions with it", async () => {
    const state = new StateStore(dataDir);
    for (const key of [KEY, ROOF, OTHER]) keepSession(state, key);
    write("Price the shingles");
    write("theirs", id(2), OTHER);
    expect(eraseWebsite(dataDir, KEY)).toBe(1);
    expect(said(ROOF)).toEqual([]);
    expect(new TaskStore(channel.store.db).title(KEY, id(1))).toBeNull();
    expect(said(taskKey(OTHER, id(2)))).toEqual(["theirs"]);
    state.deleteSession(KEY);
    expect(state.getSession(ROOF)).toBeNull();
    expect(state.getSession(OTHER)).not.toBeNull();
    state.close();
  });
});

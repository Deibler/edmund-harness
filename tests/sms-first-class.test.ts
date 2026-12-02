import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { sweepFireOutcomes } from "../src/ghost/outcomes.ts";
import { GhostPrefsStore } from "../src/ghost/prefs.ts";
import { ChatDb } from "../src/imessage/db.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { contactsTools, relayOrigin } from "../src/mcp/tools/contacts.ts";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { Indexer } from "../src/memory/indexer.ts";
import { VectorStore, normalize } from "../src/memory/vector-store.ts";
import { buildRelayEnvelope, relay } from "../src/relay/relay.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { chatGuidsForSession, relatedChatGuids } from "../src/sessions/session-scope.ts";
import { StateStore } from "../src/sessions/store.ts";
import { SmsStore } from "../src/sms/store.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";

/**
 * The text-message line as a full member of the harness: a conversation on
 * it relays, recalls and is scored like one on iMessage, and the two lines
 * hand a person's messages and context to each other.
 */

const OPERATOR = "+15550100001"; // on iMessage, and in a group text
const SAM = "+15550100002"; // SMS-only: chat.db has a row from one failed iMessage
const PAT = "+15550100003"; // on iMessage only
const GROUP = "CH0123456789abcdef0123456789abcdef";
const IM_GROUP = "chat-family";

let dataDir: string;
let state: StateStore;
let crons: CronStore;
let sms: SmsStore;
let chat: { path: string; cleanup: () => void };
let chatDb: ChatDb;
const contacts = new ContactBook([]);

function makeConfig(): Config {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    outbound: { mode: "*" },
    alerts: { operator_handle: OPERATOR },
    sms: { enabled: true, from: "+15550100000", messaging_service_sid: "MGtest" },
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "sms-first-class-"));
  state = new StateStore(dataDir);
  crons = new CronStore(dataDir);
  sms = new SmsStore(dataDir);
  sms.registerConversation(GROUP, "group");
  sms.upsertGroup({ conversationSid: GROUP, friendlyName: null, participants: [OPERATOR, SAM] });
  sms.registerConversation("CHdmSam", "dm", SAM);

  chat = emptyChatDb();
  const w = new Database(chat.path);
  w.exec("ALTER TABLE chat ADD COLUMN style INTEGER");
  w.exec(`INSERT INTO chat (ROWID, guid, chat_identifier, style, display_name) VALUES
    (1, 'any;-;${OPERATOR}', '${OPERATOR}', 45, NULL),
    (2, 'any;-;${SAM}', '${SAM}', 45, NULL),
    (3, 'any;-;${PAT}', '${PAT}', 45, NULL),
    (4, '${IM_GROUP}', '${IM_GROUP}', 43, 'Family')`);
  w.exec(`INSERT INTO handle (ROWID, id, service) VALUES
    (1, '${OPERATOR}', 'iMessage'), (2, '${SAM}', 'iMessage'), (3, '${PAT}', 'iMessage')`);
  w.exec(`INSERT INTO chat_handle_join (chat_id, handle_id) VALUES
    (1, 1), (2, 2), (3, 3), (4, 1), (4, 3)`);
  w.close();
  chatDb = new ChatDb(chat.path);
});
afterEach(() => {
  state.close();
  crons.close();
  sms.close();
  chatDb.close();
  chat.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

const session = (key: string, isGroup: 0 | 1, lastInboundMs: number) =>
  state.upsertSession({
    sessionKey: key,
    claudeSessionId: null,
    chatGuid: key.startsWith("sms:") ? `sms:${key.split(":").slice(2).join(":")}` : "",
    isGroup,
    lastInboundMs,
    lastOutboundMs: 0,
  });

function ctxFor(sessionKey: string): ToolContext {
  return {
    config: makeConfig(),
    cron: crons,
    chatDb,
    contacts,
    sessionKey,
    dataDir,
  } as unknown as ToolContext;
}
const tool = (sessionKey: string, name: string) =>
  contactsTools(ctxFor(sessionKey)).find((t) => t.name === name)!;
const textOf = (out: unknown) => (out as { content: { text: string }[] }).content[0]!.text;
const deps = () => ({ config: makeConfig(), chatDb, contacts, state, crons, sms });
const relayInput = (over: Record<string, unknown>) => ({
  originatorDisplayName: "Jordan",
  originatorHandle: OPERATOR,
  message: "dinner is at seven",
  additionalContext: null,
  isGroupChat: false,
  inboundDepth: 0,
  ...over,
});

describe("which line reaches a person, when none is named", () => {
  test("the one they last wrote on: a chat.db row is not proof iMessage reaches them", () => {
    session(`sms:dm:${SAM}`, 0, 5_000);
    session(`imessage:dm:${SAM}`, 0, 0); // pre-warmed by an iMessage that bounced
    const r = relay(relayInput({ phoneNumber: SAM }), deps());
    expect(r.ok && r.targetSessionKey).toBe(`sms:dm:${SAM}`);
  });

  test("someone who answers on iMessage is reached there, though they are in a group text", () => {
    session(`imessage:dm:${OPERATOR}`, 0, 9_000);
    session(`sms:dm:${OPERATOR}`, 0, 5_000);
    const r = relay(relayInput({ phoneNumber: OPERATOR, originatorHandle: PAT }), deps());
    expect(r.ok && r.targetSessionKey).toBe(`imessage:dm:${OPERATOR}`);
  });

  test("a line that is named is the line used", () => {
    session(`sms:dm:${SAM}`, 0, 5_000);
    const r = relay(relayInput({ phoneNumber: SAM, channel: "imessage" }), deps());
    expect(r.ok && r.targetSessionKey).toBe(`imessage:dm:${SAM}`);
  });
});

describe("a relay says exactly how to answer it", () => {
  const envelope = (replyTo: Parameters<typeof buildRelayEnvelope>[0]["replyTo"]) =>
    buildRelayEnvelope({
      originatorDisplayName: "Sam",
      message: "m",
      additionalContext: null,
      depth: 1,
      targetIsGroup: false,
      replyTo,
    });

  test("to someone on the text-message line: their number and that line", () => {
    const env = envelope({ kind: "dm", handle: SAM, channel: "sms" });
    expect(env).toContain(`phone_number "${SAM}" and channel "sms"`);
  });

  test("to someone on iMessage: no line named", () => {
    const env = envelope({ kind: "dm", handle: PAT, channel: "imessage" });
    expect(env).toContain(`phone_number "${PAT}"`);
    expect(env).not.toContain('channel "sms"');
  });

  test("to a room: the room's id, not the person who asked", () => {
    const env = envelope({ kind: "group", groupChatId: `sms:${GROUP}`, label: "with Jordan, Sam" });
    expect(env).toContain(`group_chat_id "sms:${GROUP}"`);
    expect(env).toContain("is_group_chat true");
  });
});

describe("someone on the text-message line asks for a message to be passed on", () => {
  test("it reaches the operator's own conversation, which is told how to answer by text", async () => {
    session(`imessage:dm:${OPERATOR}`, 0, 9_000);
    const out = textOf(
      await tool(`sms:dm:${SAM}`, "message_contact").handler({
        message: "can you call me about saturday",
        is_group_chat: false,
        phone_number: OPERATOR,
      } as never),
    );
    expect(out).toContain(`relayed to imessage:dm:${OPERATOR}`);
    const job = crons.listActive().find((j) => j.sessionKey === `imessage:dm:${OPERATOR}`)!;
    expect(job.systemEvent).toContain("can you call me about saturday");
    expect(job.systemEvent).toContain(`phone_number "${SAM}" and channel "sms"`);
  });

  test("and the answer goes back to them by text with no line named", async () => {
    session(`sms:dm:${SAM}`, 0, 5_000);
    const out = textOf(
      await tool(`imessage:dm:${OPERATOR}`, "message_contact").handler({
        message: "calling you at four",
        is_group_chat: false,
        phone_number: SAM,
      } as never),
    );
    expect(out).toContain(`relayed to sms:dm:${SAM}`);
  });
});

describe("a relay from a group chat", () => {
  test("is from whoever's message started the turn, and is answered into the room", async () => {
    const key = `sms:group:${GROUP}`;
    session(key, 1, 5_000);
    session(`imessage:dm:${PAT}`, 0, 1_000);
    state.setTurnDepth(key, 0, SAM);
    const origin = relayOrigin(ctxFor(key), state);
    expect(origin.originatorHandle).toBe(SAM);
    expect(origin.replyTo).toEqual({
      kind: "group",
      groupChatId: `sms:${GROUP}`,
      label: `with ${OPERATOR}, ${SAM}`,
    });

    const out = textOf(
      await tool(key, "message_contact").handler({
        message: "the order is ready",
        is_group_chat: false,
        phone_number: PAT,
      } as never),
    );
    expect(out).toContain(`relayed to imessage:dm:${PAT}`);
    const job = crons.listActive().find((j) => j.sessionKey === `imessage:dm:${PAT}`)!;
    expect(job.systemEvent).toContain(`[Relay from ${SAM}`);
    expect(job.systemEvent).toContain(`group_chat_id "sms:${GROUP}"`);
  });

  test("the person who asked must be in a group they post into", async () => {
    const key = `sms:group:${GROUP}`;
    state.setTurnDepth(key, 0, SAM); // Sam is not in the iMessage family group
    const out = await tool(key, "message_contact").handler({
      message: "hello family",
      is_group_chat: true,
      group_chat_id: IM_GROUP,
    } as never);
    expect(textOf(out)).toContain("not a participant");
    expect(crons.listActive().length).toBe(0);

    state.setTurnDepth(key, 0, OPERATOR); // the operator is in both
    const ok = await tool(key, "message_contact").handler({
      message: "hello family",
      is_group_chat: true,
      group_chat_id: IM_GROUP,
    } as never);
    expect(textOf(ok)).toContain(`relayed to imessage:group:${IM_GROUP}`);
  });

  test("a turn nobody's message started speaks for the room, which reaches only rooms it shares someone with", async () => {
    const key = `imessage:group:${IM_GROUP}`; // operator and Pat
    state.setTurnDepth(key, 1, null); // a relay being answered
    const origin = relayOrigin(ctxFor(key), state);
    expect(origin.originatorHandle).toBe("");
    expect(origin.originatorDisplayName).toBe('the group chat "Family"');
    expect(origin.originGroupMembers?.sort()).toEqual([OPERATOR, PAT]);

    // The group text has the operator in it too: the rooms overlap.
    const shared = relay(
      relayInput({ ...origin, isGroupChat: true, groupChatId: `sms:${GROUP}` }),
      deps(),
    );
    expect(shared.ok).toBe(true);
    // A room with nobody in common is refused.
    sms.registerConversation("CHffffffffffffffffffffffffffffffff", "group");
    sms.upsertGroup({
      conversationSid: "CHffffffffffffffffffffffffffffffff",
      friendlyName: null,
      participants: [SAM, "+15550100009"],
    });
    const apart = relay(
      relayInput({
        ...origin,
        isGroupChat: true,
        groupChatId: "sms:CHffffffffffffffffffffffffffffffff",
      }),
      deps(),
    );
    expect(apart.ok).toBe(false);
  });

  test("the sender of one turn is not the sender of the next", () => {
    const key = `sms:group:${GROUP}`;
    state.setTurnDepth(key, 0, SAM);
    expect(state.turnSender(key)).toBe(SAM);
    state.setTurnDepth(key, 0, null); // a scheduled turn
    expect(state.turnSender(key)).toBeNull();
  });
});

describe("a session's chats, for recall and everything else that asks", () => {
  test("a text-message conversation is its own chat first", () => {
    expect(chatGuidsForSession(`sms:group:${GROUP}`, chatDb, contacts)).toEqual([`sms:${GROUP}`]);
    expect(chatGuidsForSession(`sms:dm:${SAM}`, chatDb, contacts)).toEqual([
      `sms:${SAM}`,
      `any;-;${SAM}`,
    ]);
  });

  test("an iMessage conversation is unchanged", () => {
    expect(chatGuidsForSession(`imessage:dm:${PAT}`, chatDb, contacts)).toEqual([`any;-;${PAT}`]);
    expect(chatGuidsForSession(`imessage:group:${IM_GROUP}`, chatDb, contacts)).toEqual([IM_GROUP]);
  });

  test("the same person's other line is related; a group has no other line", () => {
    expect(relatedChatGuids(`imessage:dm:${PAT}`, chatDb, contacts)).toEqual([`sms:${PAT}`]);
    expect(relatedChatGuids(`sms:dm:${SAM}`, chatDb, contacts)).toEqual([`any;-;${SAM}`]);
    expect(relatedChatGuids(`sms:group:${GROUP}`, chatDb, contacts)).toEqual([]);
    expect(relatedChatGuids(`imessage:group:${IM_GROUP}`, chatDb, contacts)).toEqual([]);
    expect(relatedChatGuids("mirror:pi", chatDb, contacts)).toEqual([]);
  });
});

describe("recall reads the text-message line", () => {
  const provider = new HashEmbedProvider("hash", 64);
  let store: VectorStore;
  let indexer: Indexer;
  beforeEach(() => {
    store = new VectorStore(join(dataDir, "db", "recall.sqlite"));
    const sandboxRoot = join(dataDir, "sandbox");
    mkdirSync(sandboxRoot, { recursive: true });
    indexer = new Indexer(chatDb, store, provider, {
      maxChars: 2000,
      minChars: 4,
      batchSize: 8,
      chunkSize: 100,
      backfillDays: 0,
      sandboxRoot,
      walkSandboxes: async () => ({ files: [], sessions: 0 }) as never,
    });
  });
  afterEach(() => store.close());

  const say = (conversation: string, direction: "in" | "out", body: string, sid: string) =>
    sms.record({
      conversation,
      direction,
      body,
      messageSid: sid,
      fromHandle: direction === "in" ? SAM : "",
      atMs: Date.now(),
    });

  test("every text is indexed once, under the chat its own turn runs in", async () => {
    say(SAM, "in", "can you make the sky bluer in the beach photo", "IMs1");
    say(SAM, "out", "here it is with a deeper blue", "SMs2");
    say(GROUP, "in", "the van is back from the shop", "IMs3");
    say(SAM, "in", "ok", "IMs4"); // under minChars
    indexer.attachSms((afterId, limit) => sms.rowsAfter(afterId, limit));
    const first = await indexer.tick();
    expect(first.messages).toBe(3);
    expect(store.hasRef("msg:sms-IMs1")).toBe(true);

    const q = normalize((await provider.embed(["sky bluer beach photo"])).vectors[0]!);
    const here = store.search(q, {
      scope: { kind: "this-chat", chatGuid: `sms:${SAM}` },
      limit: 5,
    });
    expect(here.map((h) => h.ref)).toContain("msg:sms-IMs1");
    expect(here.every((h) => h.chatGuid === `sms:${SAM}`)).toBe(true);
    // The group's text is the group's, not this person's.
    expect(here.map((h) => h.ref)).not.toContain("msg:sms-IMs3");

    // A second pass has nothing left to do.
    expect((await indexer.tick()).messages).toBe(0);
    say(SAM, "in", "could you try it at sunset too", "IMs5");
    expect((await indexer.tick()).messages).toBe(1);
    // Nor does a pass that starts over (a watermark reset) embed any of it again.
    store.setWatermark("sms.rowid", 0);
    expect((await indexer.tick()).messages).toBe(0);
  });

  test("with no transcript attached nothing is indexed and nothing breaks", async () => {
    say(SAM, "in", "can you make the sky bluer in the beach photo", "IMs1");
    expect((await indexer.tick()).messages).toBe(0);
  });

  test("a person's iMessage conversation can recall what they said by text, and no one else's", async () => {
    say(SAM, "in", "my dog biscuit loved the lake house", "IMs1");
    say(GROUP, "in", "the lake house needs a new dock", "IMs2");
    indexer.attachSms((afterId, limit) => sms.rowsAfter(afterId, limit));
    await indexer.tick();
    const q = normalize((await provider.embed(["lake house"])).vectors[0]!);
    const key = `imessage:dm:${SAM}`;
    const [own] = chatGuidsForSession(key, chatDb, contacts);
    const alone = store.search(q, { scope: { kind: "this-chat", chatGuid: own! }, limit: 5 });
    expect(alone.length).toBe(0);
    const across = store.search(q, {
      scope: { kind: "this-chat", chatGuid: own!, also: relatedChatGuids(key, chatDb, contacts) },
      limit: 5,
    });
    expect(across.map((h) => h.ref)).toEqual(["msg:sms-IMs1"]);
  });
});

describe("a proactive message sent by text is scored from the texts that came back", () => {
  const HOUR = 3_600_000;
  const T = Date.now() - 3 * HOUR;
  let prefs: GhostPrefsStore;
  beforeEach(() => {
    prefs = new GhostPrefsStore(dataDir);
  });
  afterEach(() => prefs.close());

  const fire = (key: string) => {
    session(key, 0, 0);
    prefs.markDelivered(
      prefs.recordFire({ sessionKey: key as SessionKey, firedAtMs: T, brief: "x", tags: [] }),
    );
  };
  const smsFirstInboundAfter = (id: string, sinceMs: number) => sms.firstInboundAfter(id, sinceMs);

  test("a reply on the line is engagement", () => {
    const key = `sms:dm:${SAM}`;
    fire(key);
    sms.record({
      conversation: SAM,
      direction: "in",
      body: "ha, thanks for that",
      fromHandle: SAM,
      messageSid: "IMr1",
      atMs: T + HOUR,
    });
    sweepFireOutcomes({ prefs, chatDb, state, smsFirstInboundAfter }, T + 2 * HOUR);
    expect(prefs.recentFires(key as SessionKey, 1)[0]?.outcome).toBe("engaged");
  });

  test("only their own texts count, and only after the message", () => {
    const key = `sms:dm:${SAM}`;
    fire(key);
    sms.record({
      conversation: SAM,
      direction: "out",
      body: "one more",
      messageSid: "SMo1",
      atMs: T + HOUR,
    });
    sms.record({
      conversation: SAM,
      direction: "in",
      body: "earlier",
      fromHandle: SAM,
      messageSid: "IMr0",
      atMs: T - HOUR,
    });
    expect(sms.firstInboundAfter(SAM, T)).toBeNull();
  });

  test("with the line's transcript out of reach the fire waits rather than being called ignored", () => {
    const key = `sms:dm:${SAM}`;
    fire(key);
    // Long past the point where silence is scored as ignored.
    sweepFireOutcomes({ prefs, chatDb, state }, T + 30 * 24 * HOUR);
    expect(prefs.recentFires(key as SessionKey, 1)[0]?.outcome ?? null).toBeNull();
    // With the transcript in reach, the same silence is scored.
    sweepFireOutcomes({ prefs, chatDb, state, smsFirstInboundAfter }, T + 30 * 24 * HOUR);
    expect(prefs.recentFires(key as SessionKey, 1)[0]?.outcome).toBe("ignored");
  });
});

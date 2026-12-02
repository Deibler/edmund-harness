import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { ChatDb } from "../src/imessage/db.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { contactsTools } from "../src/mcp/tools/contacts.ts";
import { smsLineTools } from "../src/mcp/tools/sms-line.ts";
import { relay } from "../src/relay/relay.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import { StateStore } from "../src/sessions/store.ts";
import { SmsStore } from "../src/sms/store.ts";

/**
 * A conversation on iMessage handing something to one on the text-message
 * line. The request this exists for: "send the design to the group text with
 * Sam and me", asked in an iMessage DM, which could only be answered "my
 * handoff only reaches iMessage groups".
 */

const OPERATOR = "+15550100001";
const SAM = "+15550100002"; // in a group text with the operator; SMS-only
const NOBODY = "+15550100009";
const GROUP = "CH0123456789abcdef0123456789abcdef";

function fakeChatDb(handles: string[]): ChatDb {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, style INTEGER, display_name TEXT);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
  `);
  for (const h of handles) db.query("INSERT INTO handle(id) VALUES (?)").run(h);
  return {
    query: <T = unknown>(sql: string) =>
      db.query(sql) as unknown as {
        all: (...p: unknown[]) => T[];
        get: (...p: unknown[]) => T | undefined;
      },
  } as unknown as ChatDb;
}

function makeConfig(smsEnabled = true): Config {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    outbound: { mode: "*" },
    alerts: { operator_handle: OPERATOR },
    sms: { enabled: smsEnabled, from: "+15550100000", messaging_service_sid: "MGtest" },
  });
}

let dataDir: string;
let state: StateStore;
let crons: CronStore;
let sms: SmsStore;
const contacts = new ContactBook([]);

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "relay-sms-"));
  state = new StateStore(dataDir);
  crons = new CronStore(dataDir);
  sms = new SmsStore(dataDir);
  sms.registerConversation(GROUP, "group");
  sms.upsertGroup({ conversationSid: GROUP, friendlyName: null, participants: [OPERATOR, SAM] });
});
afterEach(() => {
  state.close();
  crons.close();
  sms.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const deps = (over: { sms?: SmsStore | null; handles?: string[] } = {}) => ({
  config: makeConfig(),
  chatDb: fakeChatDb(over.handles ?? [OPERATOR]),
  contacts,
  state,
  crons,
  sms: over.sms === undefined ? sms : over.sms,
});

const input = (over: Record<string, unknown>) => ({
  originatorDisplayName: "Jordan",
  originatorHandle: OPERATOR,
  message: "here is the poster design",
  additionalContext: null,
  isGroupChat: false,
  inboundDepth: 0,
  ...over,
});

describe("relay into a group text on the SMS line", () => {
  test("a member reaches the room's own session, which has a record to fire in", () => {
    const r = relay(input({ isGroupChat: true, groupChatId: `sms:${GROUP}` }), deps());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.targetSessionKey).toBe(`sms:group:${GROUP}`);
    // A fire for a session with no record is skipped, with "relayed" already said.
    const session = state.getSession(`sms:group:${GROUP}`);
    expect(session?.chatGuid).toBe(`sms:${GROUP}`);
    expect(session?.isGroup).toBe(1);
    const jobs = crons.listActive().filter((j) => j.sessionKey === `sms:group:${GROUP}`);
    expect(jobs.length).toBe(1);
    expect(jobs[0]!.systemEvent).toContain("here is the poster design");
    expect(jobs[0]!.systemEvent).toContain("text message (SMS)");
    expect(jobs[0]!.systemEvent).not.toContain("via iMessage");
  });

  test("the bare Conversation SID names the same room", () => {
    const r = relay(input({ isGroupChat: true, groupChatId: GROUP }), deps());
    expect(r.ok && r.targetSessionKey).toBe(`sms:group:${GROUP}`);
  });

  test("someone who is not in the room cannot post into it", () => {
    const r = relay(
      input({ isGroupChat: true, groupChatId: `sms:${GROUP}`, originatorHandle: NOBODY }),
      deps(),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not a participant/);
    expect(crons.listActive().length).toBe(0);
  });

  test("a room the line is not in, and a line that is off, are said as themselves", () => {
    const unknown = relay(
      input({ isGroupChat: true, groupChatId: "sms:CHffffffffffffffffffffffffffffffff" }),
      deps(),
    );
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toMatch(/not one this line is in/);
    const off = relay(
      input({ isGroupChat: true, groupChatId: `sms:${GROUP}` }),
      deps({ sms: null }),
    );
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.error).toMatch(/not running/);
  });

  test("an attached image is staged for the room and shown to its turn", () => {
    const png = join(dataDir, "design.png");
    writeFileSync(png, "not really a png");
    const r = relay(
      input({ isGroupChat: true, groupChatId: `sms:${GROUP}`, mediaPaths: [png] }),
      deps(),
    );
    expect(r.ok).toBe(true);
    const job = crons.listActive().find((j) => j.sessionKey === `sms:group:${GROUP}`);
    expect(job?.attachImages?.length).toBe(1);
    expect(job?.systemEvent).toContain("send_attachment");
  });
});

describe("relay to a person on the SMS line", () => {
  test("channel sms reaches their SMS conversation even when chat.db knows the number", () => {
    // chat.db has a row for anyone iMessage was ever tried on, delivered or not.
    const r = relay(
      input({ phoneNumber: SAM, channel: "sms" }),
      deps({ handles: [OPERATOR, SAM] }),
    );
    expect(r.ok && r.targetSessionKey).toBe(`sms:dm:${SAM}`);
    expect(state.getSession(`sms:dm:${SAM}`)?.chatGuid).toBe(`sms:${SAM}`);
  });

  test("with no channel named, a number only the SMS line knows goes there", () => {
    const r = relay(input({ phoneNumber: SAM }), deps());
    expect(r.ok && r.targetSessionKey).toBe(`sms:dm:${SAM}`);
  });

  test("with no channel named, iMessage history wins as before", () => {
    const r = relay(input({ phoneNumber: SAM }), deps({ handles: [OPERATOR, SAM] }));
    expect(r.ok && r.targetSessionKey).toBe(`imessage:dm:${SAM}`);
  });

  test("a number that has never been on the line is not cold-texted", () => {
    const r = relay(input({ phoneNumber: NOBODY, channel: "sms" }), deps());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/never been on the text-message line/);
    expect(crons.listActive().length).toBe(0);
    // …until the operator opens the line to it.
    sms.admit(NOBODY, "operator");
    const again = relay(input({ phoneNumber: NOBODY, channel: "sms" }), deps());
    expect(again.ok && again.targetSessionKey).toBe(`sms:dm:${NOBODY}`);
  });
});

function ctxFor(sessionKey: string, config = makeConfig()): ToolContext {
  return {
    config,
    cron: crons,
    chatDb: fakeChatDb([OPERATOR]),
    contacts,
    sessionKey,
    dataDir,
  } as unknown as ToolContext;
}

const textOf = (out: unknown) => (out as { content: { text: string }[] }).content[0]!.text;

describe("list_contacts and message_contact see the SMS line", () => {
  test("a group text the caller is in is listed with the id message_contact takes", async () => {
    const ctx = ctxFor(`imessage:dm:${OPERATOR}`);
    const list = contactsTools(ctx).find((t) => t.name === "list_contacts")!;
    const out = textOf(await list.handler({} as never));
    expect(out).toContain(`sms:${GROUP}`);
    expect(out).toContain(SAM);

    const send = contactsTools(ctx).find((t) => t.name === "message_contact")!;
    const sentOut = textOf(
      await send.handler({
        message: "the poster design",
        is_group_chat: true,
        group_chat_id: `sms:${GROUP}`,
      } as never),
    );
    expect(sentOut).toContain(`relayed to sms:group:${GROUP}`);
  });

  test("a group text the caller is not in is not listed", async () => {
    const ctx = ctxFor(`imessage:dm:${NOBODY}`);
    const list = contactsTools(ctx).find((t) => t.name === "list_contacts")!;
    expect(textOf(await list.handler({} as never))).not.toContain(GROUP);
  });

  test("a DM on the SMS line is marked as one", async () => {
    state.upsertSession({
      sessionKey: `sms:dm:${SAM}`,
      claudeSessionId: null,
      chatGuid: `sms:${SAM}`,
      isGroup: 0,
      lastInboundMs: 1,
      lastOutboundMs: 0,
    });
    const list = contactsTools(ctxFor(`imessage:dm:${OPERATOR}`)).find(
      (t) => t.name === "list_contacts",
    )!;
    const line = textOf(await list.handler({} as never))
      .split("\n")
      .find((l) => l.includes(SAM) && l.startsWith("  - "));
    expect(line).toContain('channel "sms"');
  });
});

describe("sms_held and sms_admit", () => {
  const hold = (body: string, atMs: number) =>
    sms.hold({
      messageSid: `IM${atMs}`,
      conversationSid: "CHdmNobody",
      handle: NOBODY,
      body,
      atMs,
    });

  test("only the operator's own conversation has them, and only with the line on", () => {
    expect(smsLineTools(ctxFor(`imessage:dm:${OPERATOR}`)).map((t) => t.name)).toEqual([
      "sms_held",
      "sms_admit",
    ]);
    expect(smsLineTools(ctxFor(`imessage:dm:${SAM}`))).toEqual([]);
    expect(smsLineTools(ctxFor(`imessage:group:chat-fam`))).toEqual([]);
    expect(smsLineTools(ctxFor(`imessage:dm:${OPERATOR}`, makeConfig(false)))).toEqual([]);
  });

  test("sms_held lists what is waiting, by sender", async () => {
    hold("is anyone there", 1_800_000_000_000);
    const tool = smsLineTools(ctxFor(`imessage:dm:${OPERATOR}`)).find(
      (t) => t.name === "sms_held",
    )!;
    const out = textOf(await tool.handler({} as never));
    expect(out).toContain(NOBODY);
    expect(out).toContain('"is anyone there"');
  });

  test("sms_admit lets the number in and hands its held texts to the conversation with it", async () => {
    hold("", 1_800_000_000_000);
    hold("can you make the sky bluer in the photo I sent", 1_800_000_060_000);
    const photo = join(dataDir, "photo.jpg");
    writeFileSync(photo, "jpeg bytes");
    const tool = smsLineTools(ctxFor(`imessage:dm:${OPERATOR}`), {
      fetchMedia: async (texts) => {
        expect(texts.length).toBe(2);
        return { paths: [photo], missed: 0 };
      },
    }).find((t) => t.name === "sms_admit")!;
    const out = textOf(await tool.handler({ handle: "+1 (555) 010-0009" } as never));
    expect(out).toContain("2 held texts");
    expect(out).toContain(`sms:dm:${NOBODY}`);

    expect(sms.admission(NOBODY)?.reason).toBe("operator");
    expect(sms.held(NOBODY).length).toBe(0);
    // In the transcript at the times they came, so the turn's history has them.
    const lines = sms.recentLines(NOBODY, 10);
    expect(lines.map((l) => l.text)).toEqual([
      "[photo or other attachment]",
      "can you make the sky bluer in the photo I sent",
    ]);
    expect(lines[1]!.timestampMs).toBe(1_800_000_060_000);
    // And a turn is queued in that conversation, with a record to fire in.
    expect(state.getSession(`sms:dm:${NOBODY}`)?.chatGuid).toBe(`sms:${NOBODY}`);
    const job = crons.listActive().find((j) => j.sessionKey === `sms:dm:${NOBODY}`);
    expect(job?.systemEvent).toContain("held texts released");
    expect(job?.systemEvent).toContain('"can you make the sky bluer in the photo I sent"');
    expect(job?.attachImages?.length).toBe(1);
  });

  test("sms_admit on a number with nothing held opens the line and queues nothing", async () => {
    const tool = smsLineTools(ctxFor(`imessage:dm:${OPERATOR}`)).find(
      (t) => t.name === "sms_admit",
    )!;
    const out = textOf(await tool.handler({ handle: NOBODY } as never));
    expect(out).toContain("Nothing of theirs was being held");
    expect(sms.admission(NOBODY)).not.toBeNull();
    expect(crons.listActive().length).toBe(0);
  });

  test("sms_admit refuses what is not a phone number", async () => {
    const tool = smsLineTools(ctxFor(`imessage:dm:${OPERATOR}`)).find(
      (t) => t.name === "sms_admit",
    )!;
    const out = await tool.handler({ handle: "sam@example.com" } as never);
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect(sms.admission("sam@example.com")).toBeNull();
  });
});

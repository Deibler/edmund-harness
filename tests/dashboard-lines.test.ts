import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contactsRoutes, unsavedPeople } from "../dashboard/server/routes/contacts.ts";
import { messagesRoutes } from "../dashboard/server/routes/messages.ts";
import {
  configureLabels,
  sessionChannel,
  sessionLabel,
  sessionMembers,
} from "../dashboard/server/services/labels.ts";
import type { ChatLine, UnsavedPersonDto } from "../dashboard/server/types.ts";
import { ChatDb } from "../src/imessage/db.ts";
import type { ContactBook } from "../src/sessions/contacts.ts";
import { StateStore } from "../src/sessions/store.ts";
import type { SmsChannelDelivery } from "../src/sms/sender.ts";
import { SmsStore } from "../src/sms/store.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";

/**
 * Every dashboard page names and reads a conversation through the same few
 * helpers, and until 2026-12-02 each of them asked chat.db alone. A
 * conversation on the text-message line showed as an id with no members, no
 * history, and a send button that handed it to iMessage.
 */

const JORDAN = "+15550100001"; // in the address book
const SAM = "+15550100002"; // a learned name only
const NOBODY = "+15550100009"; // no name anywhere
const GROUP = "CH0123456789abcdef0123456789abcdef";
const T0 = 1_790_000_000_000;

const contacts = {
  displayName: (h: string) => (h === JORDAN ? "Jordan Carter" : null),
  canon: (h: string) => h,
} as unknown as ContactBook;
const learnedName = (h: string) => (h === SAM ? "Sam" : null);

let dataDir: string;
let sms: SmsStore;
let state: StateStore;
let chat: { path: string; cleanup: () => void };
let chatDb: ChatDb;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "dash-lines-"));
  sms = new SmsStore(dataDir);
  state = new StateStore(dataDir);
  chat = emptyChatDb();
  chatDb = new ChatDb(chat.path);
  sms.registerConversation(GROUP, "group");
  sms.upsertGroup({ conversationSid: GROUP, friendlyName: null, participants: [JORDAN, SAM] });
  configureLabels({ sms, learnedName });
});
afterEach(() => {
  configureLabels({ sms: null, learnedName: () => null });
  sms.close();
  state.close();
  chatDb.close();
  chat.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

const session = (key: string, isGroup: 0 | 1, lastInboundMs = T0) =>
  state.upsertSession({
    sessionKey: key,
    claudeSessionId: null,
    chatGuid: key.startsWith("sms:") ? `sms:${key.split(":").slice(2).join(":")}` : "",
    isGroup,
    lastInboundMs,
    lastOutboundMs: 0,
  });

describe("a conversation's label", () => {
  const deps = () => ({ contacts, chatDb });

  test("a group text is named by its people, and marked as SMS", () => {
    expect(sessionLabel(`sms:group:${GROUP}`, deps())).toBe("Jordan Carter, Sam · SMS");
    expect(sessionMembers(`sms:group:${GROUP}`, deps())).toEqual(["Jordan Carter", "Sam"]);
  });

  test("a group text with a name of its own uses it", () => {
    sms.upsertGroup({ conversationSid: GROUP, friendlyName: "Dispatch", participants: [JORDAN] });
    expect(sessionLabel(`sms:group:${GROUP}`, deps())).toBe("Dispatch · SMS");
  });

  test("a person is named from the books, then a learned name, then the number, on either line", () => {
    expect(sessionLabel(`sms:dm:${SAM}`, deps())).toBe("Sam · SMS");
    expect(sessionLabel(`imessage:dm:${SAM}`, deps())).toBe("Sam");
    expect(sessionLabel(`imessage:dm:${JORDAN}`, deps())).toBe("Jordan Carter");
    expect(sessionLabel(`sms:dm:${NOBODY}`, deps())).toBe(`${NOBODY} · SMS`);
  });

  test("the same person's two conversations are told apart", () => {
    expect(sessionLabel(`sms:dm:${JORDAN}`, deps())).not.toBe(
      sessionLabel(`imessage:dm:${JORDAN}`, deps()),
    );
  });

  test("the line a conversation is on", () => {
    expect(sessionChannel(`sms:group:${GROUP}`)).toBe("sms");
    expect(sessionChannel(`sms:dm:${SAM}`)).toBe("sms");
    expect(sessionChannel(`imessage:dm:${SAM}`)).toBe("imessage");
    expect(sessionChannel("mirror:pi")).toBe("other");
  });

  test("with the line off an SMS room is still called a group text, not an id", () => {
    configureLabels({ sms: null });
    expect(sessionLabel(`sms:group:${GROUP}`, deps())).toBe("Group text · SMS");
  });
});

describe("a session's messages, and sending into it", () => {
  let sent: { chatGuid: string; isGroup: boolean; text: string }[];
  let result: SmsChannelDelivery;
  const app = (withSms = true) =>
    messagesRoutes({
      state,
      chatDb,
      contacts,
      sms: withSms
        ? {
            store: sms,
            sender: async () => async (args) => {
              sent.push(args);
              return result;
            },
          }
        : null,
    });
  beforeEach(() => {
    sent = [];
    result = { sent: 1, sentChunks: ["x"], errors: [], silenced: false };
    session(`sms:group:${GROUP}`, 1);
    session(`sms:dm:${SAM}`, 0);
    sms.record({
      conversation: GROUP,
      direction: "in",
      body: "who has the van",
      fromHandle: SAM,
      messageSid: "IMg1",
      atMs: T0,
    });
    sms.record({
      conversation: GROUP,
      direction: "out",
      body: "Jordan does, until four",
      messageSid: "IMg2",
      atMs: T0 + 1_000,
    });
  });
  const keyOf = (key: string) => encodeURIComponent(key);

  test("history comes from the line's own transcript, with names", async () => {
    const res = await app().request(`/${keyOf(`sms:group:${GROUP}`)}/history`);
    const { lines } = (await res.json()) as { lines: ChatLine[] };
    expect(lines.map((l) => [l.fromLabel, l.text])).toEqual([
      ["Sam", "who has the van"],
      ["You", "Jordan does, until four"],
    ]);
  });

  test("a text sent as the assistant goes out on the text-message line, to the room", async () => {
    const res = await app().request(`/${keyOf(`sms:group:${GROUP}`)}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "back at four" }),
    });
    expect(res.status).toBe(200);
    expect(sent).toEqual([{ chatGuid: `sms:${GROUP}`, isGroup: true, text: "back at four" }]);
    const rec = state.getSession(`sms:group:${GROUP}`)!;
    expect(rec.lastOutboundMs).toBeGreaterThan(0);
  });

  test("and to a person", async () => {
    await app().request(`/${keyOf(`sms:dm:${SAM}`)}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "on my way" }),
    });
    expect(sent).toEqual([{ chatGuid: `sms:${SAM}`, isGroup: false, text: "on my way" }]);
  });

  test("a send the line refused is an error, not a success", async () => {
    result = { sent: 0, sentChunks: [], errors: ["recipient opted out"], silenced: false };
    const res = await app().request(`/${keyOf(`sms:dm:${SAM}`)}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(res.status).toBe(502);
  });

  test("with the line off, an SMS session is never handed to iMessage", async () => {
    const res = await app(false).request(`/${keyOf(`sms:dm:${SAM}`)}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(res.status).toBe(503);
    const hist = await app(false).request(`/${keyOf(`sms:dm:${SAM}`)}/history`);
    expect(((await hist.json()) as { lines: unknown[] }).lines).toEqual([]);
  });
});

describe("people nobody has named", () => {
  const deps = () => ({ state, contacts, sms, learnedName });

  test("everyone the assistant talks to on either line whom the books cannot name", () => {
    session(`sms:dm:${SAM}`, 0, T0 + 5_000);
    session(`imessage:dm:${NOBODY}`, 0, T0);
    session(`imessage:dm:${JORDAN}`, 0, T0); // named: not listed
    const people = unsavedPeople(deps());
    expect(people.map((p) => p.handle)).toEqual([SAM, NOBODY]);
    const sam = people[0]!;
    expect(sam.learnedName).toBe("Sam");
    expect(sam.lines).toEqual(["sms"]);
    expect(sam.seenIn).toEqual(["DM", "Jordan Carter, Sam · SMS"]);
    expect(people[1]!.lines).toEqual(["imessage"]);
  });

  test("the assistant's own address is not someone to name, however it is written", () => {
    session("imessage:dm:bot@example.com", 0);
    session("imessage:dm:e:bot@example.com", 0);
    session(`imessage:dm:${NOBODY}`, 0);
    const people = unsavedPeople({ ...deps(), ownHandles: ["bot@example.com"] });
    expect(people.map((p) => p.handle).sort()).toEqual([NOBODY, SAM].sort());
    // Without knowing its own address it would list itself, once, not twice.
    const unaware = unsavedPeople(deps()).map((p) => p.handle);
    expect(unaware.filter((h) => h === "bot@example.com").length).toBe(1);
  });

  test("someone only ever in a group text is still found", () => {
    const people = unsavedPeople(deps());
    expect(people.map((p) => p.handle)).toEqual([SAM]);
    expect(people[0]!.seenIn).toEqual(["Jordan Carter, Sam · SMS"]);
  });

  test("the route serves them", async () => {
    const res = await contactsRoutes(deps()).request("/unsaved");
    const body = (await res.json()) as { people: UnsavedPersonDto[] };
    expect(body.people.map((p) => p.handle)).toEqual([SAM]);
  });
});

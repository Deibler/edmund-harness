import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SmsMediaSource, smsRoutes, splitBody } from "../dashboard/server/routes/sms.ts";
import { textsAppPath } from "../dashboard/server/services/textsApp.ts";
import type {
  SmsMediaItem,
  SmsThreadMessage,
  SmsThreadsResponse,
} from "../dashboard/server/types.ts";
import { type Config, ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import type { ContactBook } from "../src/sessions/contacts.ts";
import { StateStore } from "../src/sessions/store.ts";
import type { SmsChannelDelivery } from "../src/sms/sender.ts";
import { SmsStore } from "../src/sms/store.ts";

/**
 * The Texts page's API: the SMS line read as conversations, and the three
 * things the page can do to it (send a text, show an attachment, let a held
 * number in).
 */

const OWN = "+15550100000";
const JORDAN = "+15550100001"; // in the address book
const SAM = "+15550100002"; // known only by a learned name
const NOBODY = "+15550100009"; // held
const GROUP = "CH0123456789abcdef0123456789abcdef";
const T0 = 1_800_000_000_000;

let dataDir: string;
let store: SmsStore;
let state: StateStore;
let crons: CronStore;
let sent: { chatGuid: string; isGroup: boolean; text: string }[];
let sendResult: SmsChannelDelivery;

const contacts = {
  displayName: (h: string) => (h === JORDAN ? "Jordan Carter" : null),
  canon: (h: string) => h,
} as unknown as ContactBook;

function config(smsEnabled = true): Config {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: { names: ["Robin"] },
    paths: { data_dir: dataDir },
    sms: { enabled: smsEnabled, from: OWN, messaging_service_sid: "MGtest" },
  });
}

function app(over: Partial<Parameters<typeof smsRoutes>[0]> = {}) {
  return smsRoutes({
    config: config(),
    store,
    state,
    crons,
    contacts,
    learnedName: (h) => (h === SAM ? "Sam" : null),
    send: async (args) => {
      sent.push(args);
      return sendResult;
    },
    media: null,
    ...over,
  });
}

const get = async <T>(a: ReturnType<typeof app>, path: string) => {
  const res = await a.request(path);
  return { status: res.status, body: (await res.json()) as T };
};
const post = async <T>(a: ReturnType<typeof app>, path: string, body: unknown) => {
  const res = await a.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
};

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "dash-sms-"));
  store = new SmsStore(dataDir);
  state = new StateStore(dataDir);
  crons = new CronStore(dataDir);
  sent = [];
  sendResult = { sent: 1, sentChunks: ["x"], errors: [], silenced: false };

  store.registerConversation(GROUP, "group");
  store.upsertGroup({ conversationSid: GROUP, friendlyName: null, participants: [JORDAN, SAM] });
  store.registerConversation("CHdmJordan", "dm", JORDAN);
  const rec = (
    conversation: string,
    direction: "in" | "out",
    body: string,
    atMs: number,
    sid: string,
    from = "",
  ) => store.record({ conversation, direction, body, atMs, messageSid: sid, fromHandle: from });
  rec(JORDAN, "in", "what time is the game", T0, "IMa1", JORDAN);
  rec(JORDAN, "out", "Seven. Doors at six thirty.", T0 + 1_000, "SMa2");
  rec(GROUP, "in", "who is bringing dessert", T0 + 5_000, "IMg1", SAM);
  rec(GROUP, "in", "look at this [photo]", T0 + 6_000, "IMg2", SAM);
  rec(GROUP, "out", "[photo] here is one back", T0 + 7_000, "IMg3");
  store.hold({
    messageSid: "IMh1",
    conversationSid: "CHdmNobody",
    handle: NOBODY,
    body: "is this the right number",
    atMs: T0 + 9_000,
  });
});
afterEach(() => {
  store.close();
  state.close();
  crons.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("textsAppPath", () => {
  test("an app bundle under the home folder or at an absolute path", () => {
    expect(textsAppPath("~/Applications/Robin Texts.app", "/Users/robin")).toBe(
      "/Users/robin/Applications/Robin Texts.app",
    );
    expect(textsAppPath(" /Applications/Robin Texts.app ", "/Users/robin")).toBe(
      "/Applications/Robin Texts.app",
    );
  });

  test("nothing configured, a relative path, or anything that is not an app opens nothing", () => {
    expect(textsAppPath("", "/Users/robin")).toBeNull();
    expect(textsAppPath("Applications/Robin Texts.app", "/Users/robin")).toBeNull();
    expect(textsAppPath("/usr/bin/say", "/Users/robin")).toBeNull();
    expect(textsAppPath("~/run-me.sh", "/Users/robin")).toBeNull();
  });
});

describe("splitBody", () => {
  test("takes the attachment marks out of what was said and counts them", () => {
    expect(splitBody("look at this [photo] [photo]")).toEqual({
      text: "look at this",
      attachments: 2,
    });
    expect(splitBody("[voice memo]")).toEqual({ text: "", attachments: 1 });
    expect(splitBody("[photo or other attachment]")).toEqual({ text: "", attachments: 1 });
    // Words in brackets that are not a mark stay words.
    expect(splitBody("see [the attached] note")).toEqual({
      text: "see [the attached] note",
      attachments: 0,
    });
  });
});

describe("GET /threads", () => {
  test("lists conversations newest first, named from the books, a learned name, or the number", async () => {
    const { body } = await get<SmsThreadsResponse>(app(), "/threads");
    expect(body.enabled).toBe(true);
    expect(body.line).toEqual({ number: OWN, name: "Robin", canSend: true });
    expect(body.threads.map((t) => t.id)).toEqual([GROUP, JORDAN]);
    const [group, dm] = body.threads;
    expect(group!.kind).toBe("group");
    expect(group!.title).toBe("Jordan, Sam");
    expect(group!.preview).toBe("here is one back");
    expect(group!.lastFromMe).toBe(true);
    expect(dm!.title).toBe("Jordan Carter");
    expect(dm!.preview).toBe("Seven. Doors at six thirty.");
    expect(dm!.count).toBe(2);
  });

  test("a group nobody has spoken in is still listed, and held senders are apart", async () => {
    store.registerConversation("CHffffffffffffffffffffffffffffffff", "group");
    store.upsertGroup({
      conversationSid: "CHffffffffffffffffffffffffffffffff",
      friendlyName: "quiet",
      participants: [JORDAN, NOBODY],
    });
    const { body } = await get<SmsThreadsResponse>(app(), "/threads");
    expect(body.threads.map((t) => t.title)).toContain("quiet");
    // With no name of its own, a group is its people: a first name where
    // there is one, the whole number where there is not.
    store.upsertGroup({
      conversationSid: "CHffffffffffffffffffffffffffffffff",
      friendlyName: null,
      participants: [JORDAN, NOBODY],
    });
    const again = await get<SmsThreadsResponse>(app(), "/threads");
    expect(again.body.threads.map((t) => t.title)).toContain("Jordan, (555) 010-0009");
    expect(body.held.length).toBe(1);
    expect(body.held[0]!.person).toEqual({
      handle: NOBODY,
      name: "(555) 010-0009",
      named: false,
    });
    expect(body.held[0]!.texts[0]!.text).toBe("is this the right number");
    // A held sender is not a conversation yet.
    expect(body.threads.map((t) => t.id)).not.toContain(NOBODY);
  });

  test("with the line off there is nothing to show and nothing to do", async () => {
    const off = app({ config: config(false), store: null });
    const { body } = await get<SmsThreadsResponse>(off, "/threads");
    expect(body.enabled).toBe(false);
    expect((await off.request(`/threads/${JORDAN}/messages`)).status).toBe(404);
    expect((await post(off, `/threads/${JORDAN}/send`, { text: "hi" })).status).toBe(404);
    expect(sent.length).toBe(0);
  });

  test("says when it cannot send", async () => {
    const { body } = await get<SmsThreadsResponse>(app({ send: null }), "/threads");
    expect(body.line.canSend).toBe(false);
  });
});

describe("GET /threads/:id/messages", () => {
  type Page = { messages: SmsThreadMessage[]; hasMore: boolean };

  test("a conversation oldest first, with who said what", async () => {
    const { body } = await get<Page>(app(), `/threads/${GROUP}/messages`);
    expect(body.hasMore).toBe(false);
    expect(body.messages.map((m) => m.text)).toEqual([
      "who is bringing dessert",
      "look at this",
      "here is one back",
    ]);
    expect(body.messages[0]!.from).toEqual({ handle: SAM, name: "Sam", named: true });
    expect(body.messages[1]!.attachments).toBe(1);
    expect(body.messages[2]!.fromMe).toBe(true);
    expect(body.messages[2]!.from).toBeNull();
  });

  test("pages back from the oldest message shown, without a gap or a repeat", async () => {
    for (let i = 0; i < 5; i++) {
      store.record({
        conversation: JORDAN,
        direction: "in",
        body: `more ${i}`,
        atMs: T0 + 20_000 + i,
        messageSid: `IMm${i}`,
        fromHandle: JORDAN,
      });
    }
    const first = await get<Page>(app(), `/threads/${JORDAN}/messages?limit=3`);
    expect(first.body.messages.map((m) => m.text)).toEqual(["more 2", "more 3", "more 4"]);
    expect(first.body.hasMore).toBe(true);
    const before = first.body.messages[0]!.id;
    const second = await get<Page>(app(), `/threads/${JORDAN}/messages?limit=3&before=${before}`);
    expect(second.body.messages.map((m) => m.text)).toEqual([
      "Seven. Doors at six thirty.",
      "more 0",
      "more 1",
    ]);
    const third = await get<Page>(
      app(),
      `/threads/${JORDAN}/messages?limit=3&before=${second.body.messages[0]!.id}`,
    );
    expect(third.body.messages.map((m) => m.text)).toEqual(["what time is the game"]);
    expect(third.body.hasMore).toBe(false);
  });

  test("a text sent through the Messages API has no files to fetch, whatever its words", async () => {
    store.record({
      conversation: JORDAN,
      direction: "out",
      body: "I wrote [photo] in a sentence",
      atMs: T0 + 30_000,
      messageSid: "SMx1",
    });
    const { body } = await get<Page>(app(), `/threads/${JORDAN}/messages`);
    expect(body.messages[body.messages.length - 1]!.attachments).toBe(0);
  });

  test("a conversation the line does not have is not found", async () => {
    expect((await app().request(`/threads/${NOBODY}/messages`)).status).toBe(404);
    expect((await app().request("/threads/CHnope/messages")).status).toBe(404);
  });
});

describe("POST /threads/:id/send", () => {
  test("goes out through the line's sender, to the person or to the room", async () => {
    const a = app();
    const dm = await post<{ ok: boolean }>(a, `/threads/${encodeURIComponent(JORDAN)}/send`, {
      text: "  on my way  ",
    });
    expect(dm.status).toBe(200);
    const room = await post(a, `/threads/${GROUP}/send`, { text: "hello all" });
    expect(room.status).toBe(200);
    expect(sent).toEqual([
      { chatGuid: `sms:${JORDAN}`, isGroup: false, text: "on my way" },
      { chatGuid: `sms:${GROUP}`, isGroup: true, text: "hello all" },
    ]);
  });

  test("the conversation's record shows it was answered", async () => {
    const key = `sms:dm:${JORDAN}`;
    state.upsertSession({
      sessionKey: key,
      claudeSessionId: null,
      chatGuid: `sms:${JORDAN}`,
      isGroup: 0,
      lastInboundMs: Date.now() - 60_000,
      lastOutboundMs: 0,
    });
    await post(app(), `/threads/${encodeURIComponent(JORDAN)}/send`, { text: "on my way" });
    const after = state.getSession(key)!;
    expect(after.lastOutboundMs).toBeGreaterThan(after.lastInboundMs);
  });

  test("only into a conversation the line already has", async () => {
    const res = await post<{ error: string }>(app(), "/threads/%2B15550109999/send", {
      text: "hello stranger",
    });
    expect(res.status).toBe(404);
    // A held sender is not one either: letting them in is a decision of its own.
    expect((await post(app(), `/threads/${NOBODY}/send`, { text: "hi" })).status).toBe(404);
    expect(sent.length).toBe(0);
  });

  test("nothing to say, or far too much, is refused before anything is sent", async () => {
    const a = app();
    expect((await post(a, `/threads/${JORDAN}/send`, { text: "   " })).status).toBe(400);
    expect((await post(a, `/threads/${JORDAN}/send`, {})).status).toBe(400);
    expect((await post(a, `/threads/${JORDAN}/send`, { text: "x".repeat(4_001) })).status).toBe(
      400,
    );
    expect(sent.length).toBe(0);
  });

  test("a send the line refused is reported as not sent", async () => {
    sendResult = { sent: 0, sentChunks: [], errors: ["recipient opted out"], silenced: false };
    const res = await post<{ error: string }>(app(), `/threads/${JORDAN}/send`, { text: "hi" });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain("opted out");
  });

  test("without credentials it says so", async () => {
    const res = await post(app({ send: null }), `/threads/${JORDAN}/send`, { text: "hi" });
    expect(res.status).toBe(503);
  });
});

describe("attachments", () => {
  function source(files: Record<string, { contentType: string; body: string }>): SmsMediaSource & {
    listed: string[];
  } {
    const listed: string[] = [];
    return {
      listed,
      list: async (conversationSid, messageSid) => {
        listed.push(`${conversationSid}/${messageSid}`);
        return Object.entries(files).map(([sid, f]) => ({
          sid,
          contentType: f.contentType,
          filename: null,
          size: f.body.length,
        }));
      },
      path: async (_c, m) => {
        const p = join(dataDir, m.sid);
        writeFileSync(p, files[m.sid]!.body);
        return p;
      },
    };
  }
  const rowId = (sid: string) =>
    store.threadPage(GROUP, Number.MAX_SAFE_INTEGER, 50).find((r) => r.messageSid === sid)!.id;

  test("lists what a message carried, asking Twilio once", async () => {
    const media = source({ ME1: { contentType: "image/jpeg", body: "jpeg" } });
    const a = app({ media });
    const id = rowId("IMg2");
    const first = await get<{ items: SmsMediaItem[] }>(a, `/media/${id}`);
    expect(first.body.items).toEqual([
      { index: 0, contentType: "image/jpeg", kind: "photo", filename: null },
    ]);
    await get(a, `/media/${id}`);
    expect(media.listed).toEqual([`${GROUP}/IMg2`]);
  });

  test("a picture is served to be shown; anything a stranger could script is a download", async () => {
    const media = source({
      ME1: { contentType: "image/jpeg", body: "jpeg-bytes" },
      ME2: { contentType: "text/html", body: "<script>alert(1)</script>" },
      ME3: { contentType: "image/svg+xml", body: "<svg onload=alert(1)>" },
    });
    const a = app({ media });
    const id = rowId("IMg2");
    const img = await a.request(`/media/${id}/0`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(img.headers.get("content-disposition")).toBe("inline");
    expect(await img.text()).toBe("jpeg-bytes");
    for (const index of [1, 2]) {
      const res = await a.request(`/media/${id}/${index}`);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toBe("attachment");
    }
  });

  test("what is not there is not found", async () => {
    const a = app({ media: source({ ME1: { contentType: "image/jpeg", body: "j" } }) });
    expect((await a.request(`/media/${rowId("IMg2")}/5`)).status).toBe(404);
    expect((await a.request("/media/999999/0")).status).toBe(404);
    expect((await get<{ items: unknown[] }>(a, "/media/999999")).body.items).toEqual([]);
  });
});

describe("POST /held/:handle/admit", () => {
  test("lets the number in and hands its texts to the conversation with it", async () => {
    const a = app();
    const res = await post<{ ok: boolean; released: number }>(
      a,
      `/held/${encodeURIComponent(NOBODY)}/admit`,
      {},
    );
    expect(res.status).toBe(200);
    expect(res.body.released).toBe(1);
    expect(store.admission(NOBODY)).toMatchObject({ reason: "operator", by: "dashboard" });
    expect(store.held(NOBODY).length).toBe(0);
    expect(crons.listActive().filter((j) => j.sessionKey === `sms:dm:${NOBODY}`).length).toBe(1);
    // And it is a conversation now: listed, readable, and one that can be typed into.
    const threads = await get<SmsThreadsResponse>(a, "/threads");
    expect(threads.body.threads.map((t) => t.id)).toContain(NOBODY);
    expect(threads.body.held.length).toBe(0);
    expect((await post(a, `/threads/${NOBODY}/send`, { text: "hello" })).status).toBe(200);
  });

  test("what is not a phone number is refused", async () => {
    const res = await post<{ error: string }>(app(), "/held/someone%40example.com/admit", {});
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("not a phone number");
  });
});

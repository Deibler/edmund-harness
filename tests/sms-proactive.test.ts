import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../src/agents/store.ts";
import {
  type EligibilityConfig,
  type SmsEngagement,
  checkEligibility,
} from "../src/announce/eligibility.ts";
import { type OfferDeps, otherLineKey, pickOffer } from "../src/announce/offer.ts";
import { AnnouncementStore } from "../src/announce/store.ts";
import { ConfigSchema, loadConfig } from "../src/config/config.ts";
import { mayRun, runIdeator } from "../src/ideation/ideator.ts";
import { IdeationObserver, eligible } from "../src/ideation/observer.ts";
import { pageStillToGive } from "../src/ideation/settle.ts";
import {
  smsConversationOf,
  smsLines,
  smsRepliedBetween,
  sweepSmsDeliveries,
  verifySmsRecurrence,
} from "../src/ideation/sms-source.ts";
import { IdeationStore, newIdeationId } from "../src/ideation/store.ts";
import { ChatDb } from "../src/imessage/db.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { SmsStore } from "../src/sms/store.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";

/**
 * The two things the assistant brings up itself, on the text-message line:
 * a capability it mentions in a reply, and a page it builds for a recurring
 * interest. Both were iMessage-only because both measured everything from
 * chat.db, which never sees a text on that line.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-20T15:00:00-05:00");
const SAM = "+15550100002"; // only on the text-message line
const PAT = "+15550100003"; // on both
const GROUP = "CH0123456789abcdef0123456789abcdef";
const contacts = new ContactBook([]);

let dataDir: string;
let sms: SmsStore;
let chat: { path: string; cleanup: () => void };
let chatDb: ChatDb;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "sms-proactive-"));
  sms = new SmsStore(dataDir);
  chat = emptyChatDb();
  chatDb = new ChatDb(chat.path);
});
afterEach(() => {
  sms.close();
  chatDb.close();
  chat.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

let sid = 0;
/** One text on the line, `daysAgo` days before NOW. */
const text = (
  conversation: string,
  direction: "in" | "out",
  body: string,
  atMs: number,
  from = conversation,
) =>
  sms.record({
    conversation,
    direction,
    body,
    atMs,
    messageSid: `IM${++sid}`,
    fromHandle: direction === "in" ? from : "",
  });
/** They wrote once a day for `n` days, ending yesterday. */
const regular = (conversation: string, n: number) => {
  for (let d = 1; d <= n; d++) text(conversation, "in", `day ${d} of talking`, NOW - d * DAY);
};
const engagement = (): SmsEngagement => ({
  activeDays: (h, sinceMs) => sms.inboundDays(h, sinceMs),
  firstSeenMs: (h) => sms.firstInboundMs(h),
});

describe("the line's own count of how often someone writes", () => {
  test("distinct days they wrote on, their own texts only, since a time", () => {
    regular(SAM, 5);
    text(SAM, "in", "a second text the same day", NOW - DAY + HOUR);
    text(SAM, "out", "a reply is not them writing", NOW - 8 * DAY);
    expect(sms.inboundDays(SAM, NOW - 30 * DAY).length).toBe(5);
    expect(sms.inboundDays(SAM, NOW - 3 * DAY - HOUR).length).toBe(3);
    expect(sms.firstInboundMs(SAM)).toBe(NOW - 5 * DAY);
    expect(sms.firstInboundMs("+15550109999")).toBeNull();
  });
});

describe("who may be told about a capability, on the text-message line", () => {
  const cfg: EligibilityConfig = {
    window_days: 30,
    min_active_days: 12,
    min_tenure_days: 21,
    cooldown_days: 14,
    max_offers: 3,
  };
  const check = (sessionKey: string, withSms = true) =>
    checkEligibility({
      sessionKey,
      chatDb,
      contacts,
      guestTier: null,
      lastOfferMs: 0,
      config: cfg,
      sms: withSms ? engagement() : undefined,
      now: NOW,
    });

  test("someone who texts most days qualifies, though chat.db has never heard of them", () => {
    regular(SAM, 25);
    const r = check(`sms:dm:${SAM}`);
    expect(r).toEqual({ eligible: true, activeDays: 25 });
  });

  test("the occasional texter does not, and a new regular waits out the tenure floor", () => {
    regular(SAM, 3);
    text(SAM, "in", "first ever", NOW - 60 * DAY);
    const few = check(`sms:dm:${SAM}`);
    expect(few.eligible).toBe(false);
    if (!few.eligible) expect(few.reason).toContain("wrote on 3 of the last 30 days");

    regular(PAT, 14);
    const fresh = check(`sms:dm:${PAT}`);
    expect(fresh.eligible).toBe(false);
    if (!fresh.eligible) expect(fresh.reason).toContain("only known them 14d");
  });

  test("a group text is never told anything", () => {
    regular(GROUP, 25);
    const r = check(`sms:group:${GROUP}`);
    expect(r).toEqual({ eligible: false, reason: "not a direct message" });
  });

  test("with the line's transcript out of reach nobody on it qualifies", () => {
    regular(SAM, 25);
    expect(check(`sms:dm:${SAM}`, false).eligible).toBe(false);
  });
});

describe("offering a capability across a person's two lines", () => {
  let store: AnnouncementStore;
  let deps: OfferDeps;
  beforeEach(() => {
    store = new AnnouncementStore(dataDir);
    const base = loadConfig(join(import.meta.dir, "..", "config.example.toml"));
    const config = { ...base, paths: { ...base.paths, data_dir: dataDir } };
    deps = {
      config,
      dataDir,
      chatDb,
      contacts,
      guestTier: null,
      store,
      sms: engagement(),
      now: () => NOW,
    };
    store.add({
      id: "ann_1",
      title: "Skills browser",
      body: "You can now browse everything I know how to do.",
      link_path: "/skills",
      starts_ms: NOW - DAY,
      expires_ms: null,
      min_active_days: null,
      active: true,
    });
    regular(SAM, 25);
  });
  afterEach(() => store.close());

  test("a regular on the text-message line gets an offer with their own link", () => {
    const offer = pickOffer(`sms:dm:${SAM}`, deps);
    expect(offer).not.toBeNull();
    expect(offer?.url).toContain(offer?.token ?? "never");
  });

  test("told on one line is told: it is not raised again on the other", () => {
    store.recordOffer("ann_1", `imessage:dm:${SAM}`, NOW - 40 * DAY);
    store.markDelivered("ann_1", `imessage:dm:${SAM}`, NOW - 40 * DAY);
    expect(pickOffer(`sms:dm:${SAM}`, deps)).toBeNull();
  });

  test("something heard on the other line last week counts toward the cooldown", () => {
    store.add({
      id: "ann_0",
      title: "Older",
      body: "An earlier thing.",
      link_path: "",
      starts_ms: NOW - 30 * DAY,
      expires_ms: NOW - DAY,
      min_active_days: null,
      active: true,
    });
    store.recordOffer("ann_0", `imessage:dm:${SAM}`, NOW - 3 * DAY);
    expect(pickOffer(`sms:dm:${SAM}`, deps)).toBeNull();
  });

  test("the other line of a conversation", () => {
    expect(otherLineKey(`sms:dm:${SAM}`)).toBe(`imessage:dm:${SAM}`);
    expect(otherLineKey(`imessage:dm:${SAM}`)).toBe(`sms:dm:${SAM}`);
    expect(otherLineKey("imessage:dm:sam@example.com")).toBeNull();
    expect(otherLineKey(`sms:group:${GROUP}`)).toBeNull();
    expect(otherLineKey("imessage:group:chat123")).toBeNull();
  });
});

describe("the ideator reads a conversation on the text-message line", () => {
  const rule = { nowMs: NOW, windowDays: 30, minDays: 3 };

  test("only a one-to-one conversation on the line has a transcript to read", () => {
    expect(smsConversationOf(`sms:dm:${SAM}`)).toBe(SAM);
    expect(smsConversationOf(`sms:group:${GROUP}`)).toBeNull();
    expect(smsConversationOf(`imessage:dm:${SAM}`)).toBeNull();
  });

  test("the month of transcript, both sides, oldest first, rows numbered by their id", () => {
    text(SAM, "in", "thinking about the garden again", NOW - 3 * DAY);
    text(SAM, "out", "tomatoes or peppers this year", NOW - 3 * DAY + 60_000);
    text(SAM, "in", "older than the window", NOW - 40 * DAY);
    const lines = smsLines(sms, SAM, NOW - 30 * DAY, NOW);
    expect(lines.map((l) => [l.fromMe, l.text])).toEqual([
      [false, "thinking about the garden again"],
      [true, "tomatoes or peppers this year"],
    ]);
    expect(lines[0]!.rowId).toBeGreaterThan(0);
  });

  test("a thread recurs when its cited rows are theirs, here, and on enough days", () => {
    const id = (atMs: number, conversation = SAM, direction: "in" | "out" = "in") => {
      text(conversation, direction, "about the garden", atMs);
      return sms.threadRange(conversation, atMs, atMs)[0]!.id;
    };
    const a = id(NOW - 9 * DAY);
    const b = id(NOW - 5 * DAY);
    const c = id(NOW - 2 * DAY);
    const mine = id(NOW - 4 * DAY, SAM, "out");
    const elsewhere = id(NOW - 3 * DAY, PAT);
    const old = id(NOW - 45 * DAY);

    const ok = verifySmsRecurrence(sms, SAM, [a, b, c], rule);
    expect(ok.ok).toBe(true);
    expect(ok.days.length).toBe(3);

    const padded = verifySmsRecurrence(sms, SAM, [a, b, mine, elsewhere, old, 999_999], rule);
    expect(padded.ok).toBe(false);
    expect(padded.accepted).toEqual([a, b]);
    expect(padded.rejected.map((r) => r.why).sort()).toEqual([
      "from Edmund",
      "not found",
      "other chat",
      "outside window",
    ]);
  });

  test("did they write back between two times", () => {
    text(SAM, "in", "back", NOW - 2 * HOUR);
    expect(smsRepliedBetween(sms, SAM, NOW - 3 * HOUR, NOW)).toBe(true);
    expect(smsRepliedBetween(sms, SAM, NOW - HOUR, NOW)).toBe(false);
    expect(smsRepliedBetween(sms, SAM, NOW - 5 * HOUR, NOW - 3 * HOUR)).toBe(false);
  });
});

describe("a page for someone on the text-message line", () => {
  let store: IdeationStore;
  const key = `sms:dm:${SAM}` as SessionKey;
  const config = (over: Record<string, unknown> = {}) =>
    ConfigSchema.parse({
      self: { handles: [] },
      allowlist: {},
      identity: {},
      paths: { data_dir: dataDir },
      security: { model_host_access: "full" },
      ideation: { enabled: true, people: ["*"] },
      sms: { enabled: true, from: "+15550100000", messaging_service_sid: "MGtest" },
      ...over,
    });
  beforeEach(() => {
    store = new IdeationStore(dataDir);
  });
  afterEach(() => store.close());

  const page = (announcedMs: number) => {
    const id = newIdeationId();
    store.create({
      id,
      sessionKey: key,
      thread: "the garden",
      threadKey: "the garden",
      title: "A planting calendar",
      pitch: "What to sow each week.",
      why: "Asked on three days.",
      brief: "Build it.",
      evidence: [1, 2, 3],
      days: ["2026-11-10", "2026-11-12", "2026-11-14"],
      createdMs: announcedMs - HOUR,
    });
    store.markReady(id, announcedMs, `https://pages.example.com/i/${id}/`);
    store.markAnnounced(id, announcedMs);
    return id;
  };

  test("a one-to-one conversation on the line is looked at when its transcript can be read", () => {
    const c = config();
    expect(eligible(c, contacts, key, undefined, true)).toBe(true);
    expect(eligible(c, contacts, key, undefined, false)).toBe(false);
    expect(eligible(c, contacts, `sms:group:${GROUP}`, undefined, true)).toBe(false);
    const guest = (k: string) => k === key;
    expect(eligible(c, contacts, key, guest, true)).toBe(false);
  });

  test("a reply there arms a pass, and not when the line's transcript is not attached", () => {
    const make = (withSms: boolean) =>
      new IdeationObserver(
        {
          config: config(),
          chatDb,
          contacts,
          store,
          agents: new AgentStore(dataDir),
          sms: withSms ? sms : null,
        },
        60_000,
      );
    const on = make(true);
    on.onMainReplied(key);
    expect((on as unknown as { pending: Map<string, unknown> }).pending.has(key)).toBe(true);
    on.stop();
    const off = make(false);
    off.onMainReplied(key);
    expect((off as unknown as { pending: Map<string, unknown> }).pending.has(key)).toBe(false);
    off.stop();
  });

  test("its link counts as given once one of the assistant's own texts carries it", () => {
    const id = page(NOW - 2 * HOUR);
    text(SAM, "in", `someone else typing /i/${id}/ is not delivery`, NOW - HOUR);
    text(SAM, "out", `before it was ready /i/${id}/`, NOW - 3 * HOUR);
    expect(sweepSmsDeliveries(store, sms, key, SAM)).toBe(0);
    text(SAM, "out", `made you something: https://pages.example.com/i/${id}/`, NOW - 30 * 60_000);
    expect(sweepSmsDeliveries(store, sms, key, SAM)).toBe(1);
    expect(store.get(id)?.deliveredMs).toBe(NOW - 30 * 60_000);
  });

  test("with two pages waiting, a link sent before its own page was ready is not that page's delivery", () => {
    const earlier = page(NOW - 5 * HOUR);
    const later = page(NOW - 2 * HOUR);
    // Inside the earlier page's window, before the later page existed for him.
    text(SAM, "out", `https://pages.example.com/i/${later}/`, NOW - 3 * HOUR);
    expect(sweepSmsDeliveries(store, sms, key, SAM)).toBe(0);
    expect(store.get(earlier)?.deliveredMs).toBeNull();
    expect(store.get(later)?.deliveredMs).toBeNull();
  });

  test("the scheduled message is dropped when the link was already given by text", () => {
    const id = page(NOW - 2 * HOUR);
    const event = `page ready https://pages.example.com/i/${id}/ for them`;
    const cfg = config();
    expect(pageStillToGive(cfg, key, event, chatDb)).toBe(true);
    text(SAM, "out", `here: https://pages.example.com/i/${id}/`, NOW - HOUR);
    expect(pageStillToGive(cfg, key, event, chatDb)).toBe(false);
  });

  test("pacing asks the line whether they wrote back, and says so when it cannot", () => {
    const deps = { config: config(), chatDb, contacts, store, sms };
    expect(mayRun(deps, key, NOW)).toEqual({ ok: true });
    expect(mayRun({ ...deps, sms: null }, key, NOW)).toEqual({
      ok: false,
      why: "the text-message line is off",
    });
  });

  test("a pass over a thin or unreadable conversation ends before any model is called", async () => {
    const deps = { config: config(), chatDb, contacts, store, sms };
    text(SAM, "in", "hello", NOW - DAY);
    const thin = await runIdeator(deps, key, { asOfMs: NOW, dryRun: true });
    expect([thin.outcome, thin.reason]).toEqual(["skipped", "too little conversation"]);
    const unreadable = await runIdeator({ ...deps, sms: null }, key, { asOfMs: NOW, dryRun: true });
    expect([unreadable.outcome, unreadable.reason]).toEqual([
      "skipped",
      "no chat for this session",
    ]);
  });
});

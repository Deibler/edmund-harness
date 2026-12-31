/**
 * When a turn is given the note about the website (src/webchat/offer.ts): at a
 * computer or at work, to somebody who has never used it, and not again the
 * day after he brought it up.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildEnvelope } from "../src/channels/envelope.ts";
import { websiteOfferIn } from "../src/channels/turn/notes.ts";
import { loadPortalSecret } from "../src/portal/token.ts";
import type { SessionKey } from "../src/sessions/key.ts";
import { accessFor } from "../src/webchat/access.ts";
import { makeWebsiteOffer } from "../src/webchat/offer.ts";
import { WEB_SERVICE } from "../src/webchat/session.ts";
import { ChatWorld, PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";

const HANDLE = PEOPLE.friend.handle;
const KEY = keyOf(HANDLE);
const GUID = dmOf(HANDLE);
const DAY = 86_400_000;
/** A Wednesday, in local time as the hours are. */
const AT_WORK = new Date(2026, 11, 2, 10, 30).getTime();
const EVENING = new Date(2026, 11, 2, 20, 30).getTime();
const SATURDAY = new Date(2026, 11, 5, 10, 30).getTime();

let world: ChatWorld;
let now = AT_WORK;
let ask: ReturnType<typeof makeWebsiteOffer>;
const says = (text: string, over: { hasPicture?: boolean; key?: string; service?: string } = {}) =>
  ask(over.key ?? KEY, {
    messages: [{ text, service: over.service ?? "iMessage" }],
    hasPicture: over.hasPicture ?? false,
    chatGuids: [GUID],
  });
const heSaid = (text: string, atMs: number) => world.text(GUID, { from: null, text, atMs });
const isOffer = (note: string | null) => note?.includes("They have never used it") ?? false;
const isFacts = (note: string | null) => note?.includes("no account, no password") ?? false;

beforeEach(() => {
  world = new ChatWorld({} as never);
  now = AT_WORK;
  const { config, chatDb } = world.deps;
  ask = makeWebsiteOffer({ config, chatDb, dataDir: config.paths.data_dir, now: () => now });
});
afterEach(() => world.close());

describe("the moment", () => {
  test("a picture, or a computer in their words, at any hour", () => {
    now = EVENING;
    expect(says("what does this say")).toBeNull();
    expect(isOffer(says("what does this say", { hasPicture: true }))).toBe(true);
    for (const words of [
      "send it to my work email please",
      "How do I send you a file through my OneDrive?",
      "on my work computer I can't open PDFs",
      "just going to copy and paste it",
      "can you email that to me",
      "I'm at work",
    ]) {
      expect([words, isOffer(says(words))]).toEqual([words, true]);
    }
    for (const words of ["what's for dinner", "that worked", "email Sam's teacher", "pc's fault"]) {
      expect([words, says(words)]).toEqual([words, null]);
    }
  });

  test("a working day's hours are enough, once a day", () => {
    expect(isOffer(says("should it say opens at 5"))).toBe(true);
    expect(says("or 5:30")).toBeNull();
    now += DAY;
    expect(isOffer(says("morning"))).toBe(true);
    now = SATURDAY;
    expect(says("morning")).toBeNull();
  });
});

describe("who it is for", () => {
  test("not somebody who may not open the site, or who wrote from it", () => {
    expect(says("my work email", { key: "imessage:group:any;+;chat1" })).toBeNull();
    expect(says("my work email", { key: "sms:dm:+15550100002" })).toBeNull();
    expect(says("my work email", { service: WEB_SERVICE })).toBeNull();
  });

  test("not somebody who has a browser signed in, or has been shown around", () => {
    const { config } = world.deps;
    const dir = config.paths.data_dir;
    const access = accessFor(config.webchat, dir, loadPortalSecret(dir));
    access.addDevice(KEY, "Chrome on Windows");
    expect(says("my work email")).toBeNull();
    access.signOut(KEY);
    expect(isOffer(says("my work email"))).toBe(true);
    access.setWelcomed(KEY);
    expect(says("my work email")).toBeNull();
    access.close();
  });
});

describe("once he has brought it up", () => {
  test("the facts while they may be answering, then nothing for a week, then a new way", () => {
    heSaid("You can also use my website. Want me to text you the link?", AT_WORK);
    now = AT_WORK + DAY;
    expect(isFacts(says("is it private at work?"))).toBe(true);
    now = AT_WORK + 5 * DAY;
    expect(says("my work email")).toBeNull();
    now = AT_WORK + 8 * DAY;
    const second = says("my work email");
    expect(isOffer(second)).toBe(true);
    expect(second).toContain("You told them about it on December 2");
  });

  test("on three days at most, however many texts one explanation took", () => {
    for (const days of [40, 25, 12]) {
      heSaid("My website is this same chat.", AT_WORK - days * DAY);
      heSaid("Want the link to my website?", AT_WORK - days * DAY + 1_000);
      const again = says("my work email");
      expect([days, isOffer(again)]).toEqual([days, days !== 12]);
    }
  });

  test("somebody else's website is not his", () => {
    heSaid("Your website looks good", AT_WORK - DAY);
    expect(isOffer(says("my work email"))).toBe(true);
  });
});

test("asking about his site brings the facts, whoever they are", () => {
  now = EVENING;
  const note = says("is your website safe?");
  expect(isFacts(note)).toBe(true);
  expect(note).toContain(new URL(world.deps.config.webchat.origin).host);
});

test("a failure in it never costs the turn", () => {
  const turn = () => ({ messages: [], hasPicture: false, chatGuids: [] });
  const raise = (): never => {
    throw new Error("database is locked");
  };
  expect(websiteOfferIn({ websiteOffer: raise }, KEY as SessionKey, turn)).toBeUndefined();
  expect(websiteOfferIn({ websiteOffer: () => "note" }, KEY as SessionKey, raise)).toBeUndefined();
  expect(websiteOfferIn({ websiteOffer: () => "note" }, KEY as SessionKey, turn)).toBe("note");
  expect(websiteOfferIn({}, KEY as SessionKey, turn)).toBeUndefined();
});

test("the turn is shown it", () => {
  const envelope = buildEnvelope({
    messages: [
      {
        rowId: 1,
        msgGuid: "m",
        chatIdentifier: HANDLE,
        chatGuid: GUID,
        isGroup: false,
        fromHandle: HANDLE,
        fromMe: false,
        text: "my work email",
        timestampMs: AT_WORK,
        attachments: [],
        attachmentTranscripts: {},
        service: "iMessage",
        replyToGuid: null,
      },
    ],
    senderLabel: "Sam",
    lastInboundMs: null,
    isGroup: false,
    websiteOffer: says("my work email") ?? undefined,
  } as never);
  expect(envelope).toContain("Your website: this same conversation");
});

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatDb } from "../../../src/imessage/db.ts";
import { SmsStore } from "../../../src/sms/store.ts";
import { WebChatStore } from "../../../src/webchat/store.ts";
import { sideTranscriptOf } from "../../../src/webchat/transcript.ts";
import {
  classifyReply,
  findAskGuid,
  findDecision,
  isBareReply,
  smsReaction,
  smsRecord,
  tapbackTarget,
} from "../src/approval.ts";

const APPROVER = "+15555550100";
const OTHER = "+15555550199";
const dir = mkdtempSync(join(tmpdir(), "printer-approval-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const path = join(dir, "chat.db");
const appleNs = (ms: number) => (ms - 978_307_200_000) * 1_000_000;

{
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, handle_id INTEGER, is_from_me INTEGER,
      date INTEGER, attributedBody BLOB, associated_message_guid TEXT, associated_message_type INTEGER);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    INSERT INTO chat VALUES (1, 'any;-;${APPROVER}'), (2, 'any;+;group1'), (3, 'any;+;group2'), (4, 'any;+;group3'), (5, 'any;+;group4');
    INSERT INTO handle VALUES (1, '${APPROVER}'), (2, '${OTHER}');
  `);
  db.close();
}

let rowid = 1;
function add(
  chat: number,
  opts: {
    from?: number | null;
    text?: string;
    at: number;
    type?: number;
    assoc?: string;
    guid?: string;
  },
) {
  const db = new Database(path);
  const id = rowid++;
  db.query(
    "INSERT INTO message (ROWID, guid, text, handle_id, is_from_me, date, associated_message_type, associated_message_guid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    opts.guid ?? `g${id}`,
    opts.text ?? null,
    opts.from ?? null,
    opts.from ? 0 : 1,
    appleNs(opts.at),
    opts.type ?? 0,
    opts.assoc ?? null,
  );
  db.query("INSERT INTO chat_message_join VALUES (?, ?)").run(chat, id);
  db.close();
  return opts.guid ?? `g${id}`;
}

const T = Date.now() - 3600_000;

describe("what counts as a yes", () => {
  test("short plain answers decide; hedged ones do not", () => {
    for (const y of [
      "yes",
      "Yep!",
      "ok print it",
      "go ahead",
      "sure",
      "yeah go for it",
      "👍",
      "Do it",
    ]) {
      expect([y, classifyReply(y, "start")]).toEqual([y, "approve"]);
    }
    for (const n of ["no", "not yet", "wait", "hold off", "nope", "don't"]) {
      expect([n, classifyReply(n, "start")]).toEqual([n, "decline"]);
    }
    for (const h of [
      "yes but swap the blue first",
      "is it PLA?",
      "ok wait",
      "yes after dinner",
      "no problem, go ahead",
      "sure, once Sam is home",
      "",
      "yes ".repeat(20),
    ]) {
      expect([h, classifyReply(h, "start")]).toEqual([h, null]);
    }
  });

  test("for a cancel, 'stop it' and 'cancel it' are the yes", () => {
    expect(classifyReply("yes cancel it", "cancel")).toBe("approve");
    expect(classifyReply("stop it", "cancel")).toBe("approve");
    expect(classifyReply("no keep going", "cancel")).toBe("decline");
    expect(classifyReply("cancel it", "start")).toBe("decline");
  });

  test("for a plate check, 'clear' is the yes and anything on the plate is the no", () => {
    for (const y of [
      "yes",
      "clear",
      "yes it's clear",
      "all clear",
      "looks clear",
      "it's empty",
      "yep all good",
      "👍",
    ]) {
      expect([y, classifyReply(y, "plate")]).toEqual([y, "approve"]);
    }
    for (const n of [
      "no",
      "not clear",
      "it isn't clear",
      "there's a strand on it",
      "still has the benchy",
      "something's on it",
    ]) {
      expect([n, classifyReply(n, "plate")]).toEqual([n, "decline"]);
    }
    for (const h of ["is that a strand?", "clear it first", "clear once I wipe it"]) {
      expect([h, classifyReply(h, "plate")]).toEqual([h, null]);
    }
    // "clear" means nothing to a print ask.
    expect(classifyReply("clear", "start")).toBeNull();
  });

  test("for a filament check, 'loaded' is the yes and anything wrong or missing is the no", () => {
    for (const y of [
      "yes",
      "Yep all loaded",
      "they're loaded",
      "loaded",
      "that's right",
      "correct",
      "yes good to go",
      "👍",
    ]) {
      expect([y, classifyReply(y, "filament")]).toEqual([y, "approve"]);
    }
    for (const n of [
      "no",
      "not loaded",
      "the silver is wrong",
      "slot 2 is empty",
      "we ran out of white",
      "that isn't right",
      "it's a different red",
    ]) {
      expect([n, classifyReply(n, "filament")]).toEqual([n, "decline"]);
    }
    for (const h of [
      "which slot is the silver?",
      "loaded once I swap it",
      "yes but slot 2 is low",
    ]) {
      expect([h, classifyReply(h, "filament")]).toEqual([h, null]);
    }
    // "loaded" means nothing to a print ask.
    expect(classifyReply("loaded", "start")).toBeNull();
  });

  test("tapback targets lose their part prefix", () => {
    expect(tapbackTarget("p:0/ABC-1")).toBe("ABC-1");
    expect(tapbackTarget("bp:ABC-2")).toBe("ABC-2");
  });
});

describe("the decision is read from Messages", () => {
  const chatDb = new ChatDb(path);
  const approvers = [APPROVER];

  test("the approver's yes after the ask approves", () => {
    add(1, { from: null, text: "Can I print the dragon? Reply yes", at: T, guid: "ask1" });
    add(1, { from: 1, text: "yes", at: T + 60_000 });
    const d = findDecision(
      chatDb,
      { chatGuid: `any;-;${APPROVER}`, askedMs: T - 1000, askGuid: "ask1", action: "start" },
      approvers,
    );
    expect(d?.verdict).toBe("approve");
    expect(d?.by).toBe(APPROVER);
  });

  test("a yes from anyone else in a group does not count", () => {
    add(2, { from: null, text: "ask", at: T, guid: "ask2" });
    add(2, { from: 2, text: "yes", at: T + 1000 });
    expect(
      findDecision(
        chatDb,
        { chatGuid: "any;+;group1", askedMs: T - 1000, askGuid: "ask2", action: "start" },
        approvers,
      ),
    ).toBeNull();
    add(2, { from: 1, text: "go ahead", at: T + 2000 });
    expect(
      findDecision(
        chatDb,
        { chatGuid: "any;+;group1", askedMs: T - 1000, askGuid: "ask2", action: "start" },
        approvers,
      )?.text,
    ).toBe("go ahead");
  });

  test("a yes from before the ask is not a yes to it", () => {
    add(3, { from: 1, text: "yes", at: T });
    add(3, { from: null, text: "ask", at: T + 5000, guid: "ask3" });
    expect(
      findDecision(
        chatDb,
        { chatGuid: "any;+;group2", askedMs: T + 4000, askGuid: "ask3", action: "start" },
        approvers,
      ),
    ).toBeNull();
  });

  test("a hedge is skipped and the later plain answer decides", () => {
    add(4, { from: null, text: "ask", at: T, guid: "ask4" });
    add(4, { from: 1, text: "is it PLA?", at: T + 1000 });
    add(4, { from: 1, text: "no", at: T + 2000 });
    expect(
      findDecision(
        chatDb,
        { chatGuid: "any;+;group3", askedMs: T - 1, askGuid: "ask4", action: "start" },
        approvers,
      )?.verdict,
    ).toBe("decline");
  });

  test("a like counts only on the ask itself", () => {
    add(5, { from: null, text: "something else", at: T, guid: "other5" });
    add(5, { from: null, text: "ask", at: T + 1000, guid: "ask5" });
    add(5, { from: 1, at: T + 2000, type: 2001, assoc: "p:0/other5" });
    expect(
      findDecision(
        chatDb,
        { chatGuid: "any;+;group4", askedMs: T + 500, askGuid: "ask5", action: "start" },
        approvers,
      ),
    ).toBeNull();
    add(5, { from: 1, at: T + 3000, type: 2001, assoc: "p:0/ask5" });
    expect(
      findDecision(
        chatDb,
        { chatGuid: "any;+;group4", askedMs: T + 500, askGuid: "ask5", action: "start" },
        approvers,
      )?.verdict,
    ).toBe("approve");
  });

  test("the ask is found by its text among the assistant's own messages", () => {
    expect(findAskGuid(chatDb, "any;+;group4", T + 900, "ask")).toBe("ask5");
  });
});

describe("an ask in a group text is answered in the group text", () => {
  const smsDir = mkdtempSync(join(tmpdir(), "printer-approval-sms-"));
  const store = new SmsStore(smsDir);
  afterAll(() => {
    store.close();
    rmSync(smsDir, { recursive: true, force: true });
  });
  const sms = smsRecord(store);
  const chatDb = new ChatDb(path);
  const approvers = [APPROVER];
  const ASK =
    "Ready to print the bracket. Bracket for Sam: about 2 h, 40 g, textured plate. Filament: black PLA from tray 2. Reply yes to print it, or no.";
  let n = 0;
  /** One conversation per case, so no case reads another's replies. */
  const room = () => `CHroom${++n}`;
  const said = (conversation: string, from: string | null, body: string, atMs: number) =>
    store.record({
      conversation,
      direction: from ? "in" : "out",
      body,
      fromHandle: from ?? undefined,
      messageSid: `SM${conversation}-${atMs}`,
      atMs,
    });
  const ask = (conversation: string, action: "start" | "grant" | "plate" = "start") => ({
    chatGuid: `sms:${conversation}`,
    askedMs: T,
    askGuid: "",
    action,
    askText: ASK,
  });

  test("the approver's yes in that group text, after the ask, approves", () => {
    const c = room();
    said(c, null, ASK, T);
    said(c, APPROVER, "Yes", T + 30_000);
    const d = findDecision(chatDb, ask(c), approvers, { sms });
    expect(d).toEqual({
      verdict: "approve",
      by: APPROVER,
      text: "Yes",
      ms: T + 30_000,
      guid: `SM${c}-${T + 30_000}`,
    });
  });

  test("anyone else's yes does not count, and the approver's no declines", () => {
    const c = room();
    said(c, OTHER, "yes do it", T + 1_000);
    expect(findDecision(chatDb, ask(c), approvers, { sms })).toBeNull();
    said(c, APPROVER, "not yet", T + 2_000);
    expect(findDecision(chatDb, ask(c), approvers, { sms })?.verdict).toBe("decline");
  });

  test("a yes said before the ask, or in another conversation, is not a yes to it", () => {
    const c = room();
    const elsewhere = room();
    said(c, APPROVER, "yes", T - 5_000);
    said(c, APPROVER, "ok", T);
    said(elsewhere, APPROVER, "yes", T + 5_000);
    expect(findDecision(chatDb, ask(c), approvers, { sms })).toBeNull();
  });

  test("what Edmund sent is never an answer, whatever it says", () => {
    const c = room();
    said(c, null, "yes", T + 1_000);
    expect(findDecision(chatDb, ask(c), approvers, { sms })).toBeNull();
  });

  test("the record hands back what was said after the moment, and only that", () => {
    const c = room();
    said(c, APPROVER, "before", T - 1);
    said(c, APPROVER, "at", T);
    said(c, null, "ours", T + 1);
    said(c, OTHER, "theirs", T + 2);
    said(room(), APPROVER, "elsewhere", T + 3);
    expect(sms.after(c, T)).toEqual([
      { sid: `SM${c}-${T + 1}`, fromMe: true, handle: "", body: "ours", atMs: T + 1 },
      { sid: `SM${c}-${T + 2}`, fromMe: false, handle: OTHER, body: "theirs", atMs: T + 2 },
    ]);
  });

  test("a record that hands back an older message is not believed", () => {
    const careless = {
      after: () => [{ sid: "SMold", fromMe: false, handle: APPROVER, body: "yes", atMs: T }],
    };
    expect(findDecision(chatDb, ask("CHany"), approvers, { sms: careless })).toBeNull();
    // Nor one that files what Edmund sent under the approver's number.
    const confused = {
      after: () => [{ sid: "SMmine", fromMe: true, handle: APPROVER, body: "yes", atMs: T + 9 }],
    };
    expect(findDecision(chatDb, ask("CHany"), approvers, { sms: confused })).toBeNull();
  });

  test("without the line's record there is no decision", () => {
    const c = room();
    said(c, APPROVER, "yes", T + 1_000);
    expect(findDecision(chatDb, ask(c), approvers)).toBeNull();
    expect(findDecision(chatDb, ask(c), approvers, { sms: null })).toBeNull();
    expect(findDecision(chatDb, ask(c), approvers, { sms })?.verdict).toBe("approve");
  });

  test("letting someone approve their own prints is never answered by text", () => {
    const c = room();
    said(c, APPROVER, "yes", T + 1_000);
    expect(findDecision(chatDb, ask(c, "grant"), approvers, { sms })).toBeNull();
  });

  test("each line answers only its own asks", () => {
    // A text does not answer an ask made in Messages, in a chat with no reply of its own.
    const c = room();
    said(c, APPROVER, "yes", T + 1_000);
    expect(
      findDecision(
        chatDb,
        { chatGuid: "any;+;quiet-group", askedMs: T, askGuid: "", action: "start" },
        approvers,
        { sms },
      ),
    ).toBeNull();
    // And a yes in Messages does not answer an ask made in a group text.
    add(1, { from: 1, text: "yes", at: T + 90_000 });
    expect(findDecision(chatDb, ask(room()), approvers, { sms })).toBeNull();
  });

  test("a reaction is never read as words", () => {
    for (const body of [
      "Reacted 👍 to an image",
      "Liked an image",
      "Liked “Ok”",
      // Words of the ask, but too few of them to say which message was liked.
      "Liked “Reply yes”",
      "Loved “yes, go ahead”",
      "Reacted 👍 to “Sounds good, I will get it set up now.”",
      "Removed a like from “Ready to print the bracket. Bracket for Sam: about 2 h”",
    ]) {
      const c = room();
      said(c, APPROVER, body, T + 1_000);
      expect([body, findDecision(chatDb, ask(c), approvers, { sms })]).toEqual([body, null]);
    }
  });

  test("a like on the ask itself approves, a dislike declines, anything else on it decides nothing", () => {
    const quote = "Ready to print the bracket. Bracket for Sam: about 2 h, 40 g, textured plate.";
    const on = (body: string) => {
      const c = room();
      said(c, APPROVER, body, T + 1_000);
      return findDecision(chatDb, ask(c), approvers, { sms });
    };
    expect(on(`Liked “${quote}”`)).toMatchObject({ verdict: "approve", text: "(liked the ask)" });
    expect(on(`Loved "${quote}"`)).toMatchObject({ verdict: "approve", text: "(loved the ask)" });
    expect(on(`Reacted 👍🏼 to “${quote.slice(0, 40)}…”`)?.verdict).toBe("approve");
    expect(on("Reacted 👍 to “Reply yes to print it, or no.”")?.verdict).toBe("approve");
    expect(on(`Disliked “${quote}”`)).toMatchObject({ verdict: "decline" });
    expect(on(`Reacted 👎 to “${quote}”`)?.verdict).toBe("decline");
    expect(on(`Laughed at “${quote}”`)).toBeNull();
    expect(on(`Reacted 😂 to “${quote}”`)).toBeNull();
    // From someone who is not an approver it is nothing.
    const c = room();
    said(c, OTHER, `Liked “${quote}”`, T + 1_000);
    expect(findDecision(chatDb, ask(c), approvers, { sms })).toBeNull();
  });

  test("words that only begin like a reaction are still words, and a hedge is still not a yes", () => {
    const on = (body: string) => {
      const c = room();
      said(c, APPROVER, body, T + 1_000);
      return findDecision(chatDb, ask(c), approvers, { sms })?.verdict ?? null;
    };
    expect(on("Loved it, go ahead")).toBe("approve");
    expect(on("yes but swap the blue first")).toBeNull();
    expect(smsReaction("Liked “the photo”")).toEqual({ kind: "like", quote: "the photo" });
    expect(smsReaction("Reacted ❤️ to “hello there”")).toEqual({
      kind: "love",
      quote: "hello there",
    });
    expect(smsReaction("Emphasized an image")).toEqual({ kind: "other", quote: "" });
    expect(smsReaction("Liked it a lot")).toBeNull();
  });

  test("the first decision stands, and a reaction to something else is passed over on the way to it", () => {
    const c = room();
    said(c, APPROVER, "Liked “On it.”", T + 1_000);
    said(c, APPROVER, "go ahead", T + 2_000);
    said(c, APPROVER, "no wait", T + 3_000);
    expect(findDecision(chatDb, ask(c), approvers, { sms })).toMatchObject({
      verdict: "approve",
      text: "go ahead",
      ms: T + 2_000,
    });
  });
});

/**
 * A yes answers the last thing that was asked. The case this exists for:
 * with a go-ahead pending, Edmund asked whether a design should change,
 * the answer was a yes to that, and it would have been read as the go-ahead
 * for the print the change was about to replace.
 */
describe("a yes after Edmund asked something else", () => {
  const names = ["sam", "sammy"];

  test("only a reply that says yes or no and nothing more is bare", () => {
    for (const bare of [
      "Yes",
      "yes!",
      "Yep 👍",
      "ok print it",
      "Yes please, thanks",
      "go ahead Sam",
      "Go for it",
      "hold off",
      "no",
      "Not yet sammy",
    ])
      expect([bare, isBareReply(bare, "start", names)]).toEqual([bare, true]);
    for (const more of [
      "Yes the blue one",
      "yes and the plate is clear",
      "ok do the white one",
      "yes sam the second",
    ])
      expect([more, isBareReply(more, "start", names)]).toEqual([more, false]);
    // A name is only a name when it is one of the assistant's.
    expect(isBareReply("yes sam", "start", [])).toBe(false);
    expect(isBareReply("yes samuel", "start", names)).toBe(false);
    // Each ask's own way of saying yes is bare for that ask.
    expect(isBareReply("cancel it", "cancel", names)).toBe(true);
    expect(isBareReply("all clear", "plate", names)).toBe(true);
    expect(isBareReply("all clear", "start", names)).toBe(false);
  });

  test("asked for a bare answer, a reply with more in it is not a decision; otherwise it reads as before", () => {
    expect(classifyReply("Yes the blue one", "start")).toBe("approve");
    expect(classifyReply("Yes the blue one", "start", { bareOnly: true, names })).toBeNull();
    expect(classifyReply("Yes sam", "start", { bareOnly: true, names })).toBe("approve");
    expect(classifyReply("Yes sam", "start", { bareOnly: true })).toBeNull();
    expect(classifyReply("ok print it thanks", "start", { bareOnly: true, names })).toBe("approve");
    expect(classifyReply("no", "start", { bareOnly: true, names })).toBe("decline");
    expect(classifyReply("no the other design", "start", { bareOnly: true, names })).toBeNull();
  });

  test("to a cancel, saying to print it is not a yes", () => {
    expect(classifyReply("Yep try printing it", "cancel")).toBeNull();
    expect(classifyReply("print it", "cancel")).toBe("decline");
    expect(classifyReply("keep printing", "cancel")).toBe("decline");
    expect(classifyReply("yes cancel it", "cancel")).toBe("approve");
    expect(classifyReply("stop the print", "cancel")).toBe("approve");
    // And to a print it still is one.
    expect(classifyReply("Yep try printing it", "start")).toBe("approve");
  });

  describe("in Messages", () => {
    const chatDb = new ChatDb(path);
    const approvers = [APPROVER];
    const ASK = "Can I print the bracket? Reply yes to print it, or no.";
    let n = 0;
    /** A chat of its own for each case, with the ask in it. */
    const asked = (opts: { guid?: boolean; words?: boolean } = { guid: true, words: true }) => {
      const id = 100 + ++n;
      const guid = `any;+;later${id}`;
      const db = new Database(path);
      db.query("INSERT INTO chat VALUES (?, ?)").run(id, guid);
      db.close();
      const askGuid = add(id, { from: null, text: ASK, at: T + 1_000 });
      return {
        id,
        ask: {
          chatGuid: guid,
          askedMs: T,
          askGuid: opts.guid ? askGuid : "",
          action: "start" as const,
          askText: opts.words ? ASK : "",
        },
      };
    };

    test("a reply with more in it answers his question, not the ask; a bare yes still answers the ask", () => {
      const { id, ask } = asked();
      add(id, { from: null, text: "Do you want the lid in blue instead?", at: T + 60_000 });
      add(id, { from: 1, text: "Yes the blue one", at: T + 70_000 });
      expect(findDecision(chatDb, ask, approvers, { names })).toBeNull();
      add(id, { from: 1, text: "Yes Sam", at: T + 80_000 });
      expect(findDecision(chatDb, ask, approvers, { names })).toMatchObject({
        verdict: "approve",
        text: "Yes Sam",
      });
    });

    test("something he said that asks nothing changes nothing", () => {
      const { id, ask } = asked();
      add(id, { from: null, text: "I have sent you the ask.", at: T + 60_000 });
      add(id, { from: 1, text: "Yes and the plate is clear", at: T + 70_000 });
      expect(findDecision(chatDb, ask, approvers, { names })?.verdict).toBe("approve");
    });

    test("the ask's own question is not something else, known by its guid or by its words", () => {
      for (const by of [{ guid: true }, { words: true }]) {
        const { id, ask } = asked(by);
        add(id, { from: 1, text: "Yes the red one", at: T + 70_000 });
        expect([by, findDecision(chatDb, ask, approvers, { names })?.verdict]).toEqual([
          by,
          "approve",
        ]);
      }
    });

    test("a question he asks after the reply does not reach back to it", () => {
      const { id, ask } = asked();
      add(id, { from: 1, text: "Yes the red one", at: T + 70_000 });
      add(id, { from: null, text: "Shall I send the page link?", at: T + 80_000 });
      expect(findDecision(chatDb, ask, approvers, { names })?.verdict).toBe("approve");
    });
  });

  describe("in a group text", () => {
    const smsDir = mkdtempSync(join(tmpdir(), "printer-approval-sms2-"));
    const store = new SmsStore(smsDir);
    afterAll(() => {
      store.close();
      rmSync(smsDir, { recursive: true, force: true });
    });
    const sms = smsRecord(store);
    const chatDb = new ChatDb(path);
    const approvers = [APPROVER];
    const ASK = "Can I print the bracket? Reply yes to print it, or no.";
    let n = 0;
    let sid = 0;
    const said = (conversation: string, from: string | null, body: string, atMs: number) =>
      store.record({
        conversation,
        direction: from ? "in" : "out",
        body,
        fromHandle: from ?? undefined,
        messageSid: `SMlater${++sid}`,
        atMs,
      });
    const asked = () => {
      const c = `CHlater${++n}`;
      said(c, null, ASK, T + 1_000);
      return {
        c,
        ask: {
          chatGuid: `sms:${c}`,
          askedMs: T,
          askGuid: "",
          action: "start" as const,
          askText: ASK,
        },
      };
    };

    test("a reply with more in it answers his question, not the ask; a bare yes still answers the ask", () => {
      const { c, ask } = asked();
      said(c, null, "Do you want the lid in blue instead?", T + 60_000);
      said(c, APPROVER, "Yes sam the blue one.", T + 70_000);
      expect(findDecision(chatDb, ask, approvers, { sms, names })).toBeNull();
      said(c, APPROVER, "yes", T + 80_000);
      expect(findDecision(chatDb, ask, approvers, { sms, names })).toMatchObject({
        verdict: "approve",
        text: "yes",
      });
    });

    test("with nothing else asked, it reads as it always did", () => {
      const { c, ask } = asked();
      said(c, null, "I have put the ask above.", T + 60_000);
      said(c, APPROVER, "Yes the red one", T + 70_000);
      expect(findDecision(chatDb, ask, approvers, { sms, names })?.verdict).toBe("approve");
    });

    test("a question from before the ask is not one asked since, whatever the record hands back", () => {
      const careless = {
        after: () => [
          { sid: "a", fromMe: true, handle: "", body: "Which color do you want?", atMs: T - 5_000 },
          { sid: "b", fromMe: false, handle: APPROVER, body: "Yes the red one", atMs: T + 9_000 },
        ],
      };
      const ask = {
        chatGuid: "sms:CHany",
        askedMs: T,
        askGuid: "",
        action: "start" as const,
        askText: ASK,
      };
      expect(findDecision(chatDb, ask, approvers, { sms: careless, names })?.verdict).toBe(
        "approve",
      );
    });
  });
});

describe("an answer written on the website", () => {
  const web = new WebChatStore(dir);
  const chatDb = new ChatDb(path);
  chatDb.side = sideTranscriptOf(web);
  const guid = `any;-;${APPROVER}`;
  let next = T + 600_000;
  const wrote = (body: string, atMs: number, from = APPROVER) =>
    web.receive({
      sessionKey: `imessage:dm:${from}`,
      chatGuid: `any;-;${from}`,
      fromHandle: from,
      body,
      files: [],
      clientId: crypto.randomUUID(),
      rowId: -1,
      atMs,
    });
  /** A new ask, well after the last one. */
  const asked = (action: "start" | "grant" = "start") => {
    next += 60_000;
    const askGuid = add(1, { from: null, text: "Can I print the boat? Reply yes", at: next });
    const ask = { chatGuid: guid, askedMs: next - 1, askGuid, action };
    return { at: next, decided: () => findDecision(chatDb, ask, [APPROVER]) };
  };

  test("counts as one in Messages does, and the first of the two decides", () => {
    const one = asked();
    wrote("yes", one.at + 1_000);
    expect(one.decided()).toMatchObject({ verdict: "approve", by: APPROVER, text: "yes" });
    const two = asked();
    wrote("yes", two.at + 3_000);
    add(1, { from: 1, text: "no", at: two.at + 2_000 });
    expect(two.decided()?.verdict).toBe("decline");
  });

  test("not from someone else, not before the ask, and not Edmund's own words", () => {
    const { at, decided } = asked();
    wrote("yes", at - 5_000);
    wrote("yes", at + 1_000, OTHER);
    web.say({ sessionKey: `imessage:dm:${APPROVER}`, chatGuid: guid, body: "yes", atMs: at + 2 });
    expect(decided()).toBeNull();
  });

  test("a question he asked there since makes only a plain yes the answer", () => {
    const { at, decided } = asked();
    const say = { sessionKey: `imessage:dm:${APPROVER}`, chatGuid: guid };
    web.say({ ...say, body: "Which colour do you want it in?", atMs: at + 1_000 });
    wrote("ok the blue one", at + 2_000);
    expect(decided()).toBeNull();
    wrote("yes", at + 3_000);
    expect(decided()?.verdict).toBe("approve");
  });

  test("letting someone approve their own prints still takes a text", () => {
    const { at, decided } = asked("grant");
    wrote("yes", at + 1_000);
    expect(decided()).toBeNull();
    add(1, { from: 1, text: "yes", at: at + 2_000 });
    expect(decided()?.verdict).toBe("approve");
  });
});

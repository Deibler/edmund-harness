/**
 * Joining in on a live group conversation nobody brought him into
 * (gating/chip-in.ts). What matters is mostly when he does not: in a group
 * that wasn't listed, in one that told him to stay out, over somebody
 * mid-thought, about anything private, or again after the last one fell flat.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEnvelope } from "../src/channels/envelope.ts";
import { entryToInbound, parsePendingLine, toPendingEntry } from "../src/channels/session-queue.ts";
import { passesGroupRegate } from "../src/channels/turn/admission.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { chipInExamples, writeChipInExamples } from "../src/gating/chip-in-examples.ts";
import {
  ChipIn,
  type ChipInAnswer,
  chipInOff,
  chipInScore,
  howItWent,
  isLiveWithoutHim,
  setChipInOff,
} from "../src/gating/chip-in.ts";
import { ChatDb } from "../src/imessage/db.ts";
import { type InboundMessage, isChipInTurn } from "../src/imessage/types.ts";
import { readMessage } from "../src/imessage/watcher.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { chipInTools } from "../src/mcp/tools/chip-in.ts";
import { outsideAsides } from "../src/util/aside.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const CREW = "any;+;crew";
const NOW = Date.now();
const min = 60_000;
const appleNs = (ms: number) => (ms - 978_307_200_000) * 1_000_000;
const root = mkdtempSync(join(tmpdir(), "chip-in-"));
let n = 0;
let dir = root;
let w: Database;
let chatDb: ChatDb;

type Row = { at: number; text: string; who?: number; thread?: string; assoc?: [string, number] };
/** `who`: 1 and 2 are people, 0 is him. */
function add(row: number, { at, text, who = 1, thread, assoc }: Row): void {
  w.query(
    `INSERT INTO message (ROWID, guid, text, date, is_from_me, handle_id, service, thread_originator_guid,
       associated_message_guid, associated_message_type) VALUES (?, ?, ?, ?, ?, ?, 'iMessage', ?, ?, ?)`,
  ).run(
    row,
    `g${row}`,
    text,
    appleNs(at),
    who === 0 ? 1 : 0,
    who,
    thread ?? null,
    assoc?.[0] ?? null,
    assoc?.[1] ?? 0,
  );
  w.query("INSERT INTO chat_message_join VALUES (1, ?)").run(row);
}

beforeEach(() => {
  dir = join(root, String(n++));
  mkdirSync(dir);
  w = new Database(join(dir, "chat.db"));
  w.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, date INTEGER,
      is_from_me INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0, service TEXT,
      associated_message_guid TEXT, associated_message_type INTEGER DEFAULT 0, handle_id INTEGER DEFAULT 0,
      thread_originator_guid TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, style INTEGER, display_name TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename TEXT, total_bytes INTEGER, user_info BLOB);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    INSERT INTO chat VALUES (1, '${CREW}', 'crew', 43, 'Crew');
    INSERT INTO handle VALUES (1, '+15550100001'), (2, '+15550100002');
    INSERT INTO chat_handle_join VALUES (1, 1), (1, 2);
  `);
  add(1, { at: NOW - 4 * min, text: "that squirrel is back" });
  add(2, { at: NOW - 3 * min, text: "he pays rent now", who: 2 });
  add(3, { at: NOW - 2 * min, text: "more than you do" });
  add(4, { at: NOW - 9000, text: "wow", who: 2 });
  chatDb = new ChatDb(join(dir, "chat.db"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = (chip_in: Record<string, unknown> = {}, allowed = [CREW]) =>
  ConfigSchema.parse({
    paths: { data_dir: dir },
    self: { handles: [] },
    allowlist: { groups: allowed },
    identity: { names: ["edmund"] },
    keys: { openrouter: "test" },
    chip_in: { mode: "on", groups: [CREW], ...chip_in },
  });
const msg = (row = 4) => readMessage(chatDb, row)!;

const GOOD: ChipInAnswer = { kind: "banter", opening: 0.9, unwelcome: 0.1 };
/** Answers as OpenRouter gives them, by model; a model left out fails. */
function models(byModel: Record<string, ChipInAnswer>, onAsk?: () => void) {
  const asked: string[] = [];
  const bodies: string[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string };
    asked.push(body.model);
    bodies.push(String(init.body));
    onAsk?.();
    const a = byModel[body.model];
    if (!a) return new Response("down", { status: 500 });
    return Response.json({
      answers: {
        kind: { type: "choice", choice: a.kind },
        opening: { type: "noul", noul: a.opening },
        unwelcome: { type: "noul", noul: a.unwelcome },
      },
      usage: { cost: 0.0001 },
    });
  }) as unknown as typeof globalThis.fetch;
  return { asked, bodies, fetch };
}
const both = (a: ChipInAnswer) => ({
  "typesafe/jev-1.16": a,
  "google/gemini-decision-2": a,
});

function chipIn(
  o: {
    cfg?: Record<string, unknown>;
    answers?: Record<string, ChipInAnswer>;
    busy?: () => boolean;
    now?: number;
    onAsk?: () => void;
    allowed?: string[];
  } = {},
) {
  const joined: InboundMessage[] = [];
  const api = models(o.answers ?? both(GOOD), o.onAsk);
  const it = new ChipIn({
    config: config(o.cfg, o.allowed),
    chatDb,
    busy: o.busy ?? (() => false),
    join: (m) => joined.push(m),
    fetch: api.fetch,
    sleep: async () => {},
    now: () => o.now ?? NOW,
  });
  return { it, joined, asked: api.asked, bodies: api.bodies };
}
const logged = () =>
  readFileSync(join(dir, "state", "chip-in.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

describe("a conversation he could join", () => {
  test("is people going back and forth", () => {
    expect(isLiveWithoutHim(msg(), chatDb, config())).toBe(true);
    // Three messages are not yet a conversation.
    expect(isLiveWithoutHim(msg(3), chatDb, config())).toBe(false);
  });

  test("is not one person talking", () => {
    w.exec("UPDATE message SET handle_id = 1");
    expect(isLiveWithoutHim(msg(), chatDb, config())).toBe(false);
  });

  test("is not one he is already in, or was named in", () => {
    w.exec("UPDATE message SET is_from_me = 1 WHERE ROWID = 1");
    add(5, { at: NOW - 8000, text: "lol" });
    add(6, { at: NOW - 7000, text: "ok", who: 2 });
    expect(isLiveWithoutHim(msg(6), chatDb, config())).toBe(false);
    w.exec("UPDATE message SET is_from_me = 0, text = 'edmund look' WHERE ROWID = 1");
    expect(isLiveWithoutHim(msg(6), chatDb, config())).toBe(false);
    w.exec("UPDATE message SET text = 'look' WHERE ROWID = 1");
    expect(isLiveWithoutHim(msg(6), chatDb, config())).toBe(true);
  });

  test("is not a reaction", () => {
    add(5, { at: NOW - 8000, text: "Liked a message", assoc: ["p:0/g3", 2001] });
    expect(isLiveWithoutHim(msg(5), chatDb, config())).toBe(false);
  });
});

describe("judging a moment", () => {
  test("a good one wakes him, marked as nobody's request", async () => {
    const c = chipIn();
    expect(await c.it.judge(msg())).toBe("join");
    expect(c.joined.map((m) => [m.rowId, m.chipIn])).toEqual([[4, { kind: "banter" }]]);
    expect(logged()[0]).toMatchObject({ row: 4, outcome: "join", kind: "banter", mode: "on" });
    // The record is for tuning; the words stay in chat.db.
    expect(JSON.stringify(logged())).not.toContain("wow");
  });

  test("only goes to endpoints that keep nothing", async () => {
    const c = chipIn();
    await c.it.judge(msg());
    expect(c.bodies).toHaveLength(2);
    for (const b of c.bodies) {
      expect(JSON.parse(b).provider).toMatchObject({ zdr: true, data_collection: "deny" });
    }
  });

  test("shadow records the same and says nothing", async () => {
    const c = chipIn({ cfg: { mode: "shadow" } });
    expect(await c.it.judge(msg())).toBe("join");
    expect(c.joined).toEqual([]);
  });

  test("with no bar set, what the moment scored is left to him", async () => {
    const low = chipIn({ answers: both({ ...GOOD, opening: 0.1, unwelcome: 0.9 }) });
    expect(await low.it.judge(msg())).toBe("join");
    expect(low.joined).toHaveLength(1);
  });

  test("below the bar, or private to either model, he stays out", async () => {
    const low = { ...GOOD, opening: 0.3 };
    const bar = { cfg: { threshold: 0.7 }, answers: both(low) };
    expect(await chipIn(bar).it.judge(msg())).toBe("below");
    const c = chipIn({
      answers: {
        "typesafe/jev-1.16": GOOD,
        "google/gemini-decision-2": { ...GOOD, kind: "private" },
      },
    });
    expect(await c.it.judge(msg())).toBe("private");
    expect(c.joined).toEqual([]);
  });

  test("one model answering is not enough", async () => {
    const c = chipIn({ answers: { "typesafe/jev-1.16": GOOD } });
    expect(await c.it.judge(msg())).toBe("no-answer");
    expect(c.joined).toEqual([]);
  });

  test("somebody spoke meanwhile: the moment is gone", async () => {
    const during = chipIn({
      onAsk: () => {
        if (!readMessage(chatDb, 5)) add(5, { at: NOW, text: "anyway" });
      },
    });
    expect(await during.it.judge(msg())).toBe("moved-on");
    const before = chipIn();
    expect(await before.it.judge(msg())).toBe("moved-on");
    expect(before.asked).toEqual([]);
    expect([...during.joined, ...before.joined]).toEqual([]);
  });

  test("a reaction does not count as somebody speaking", async () => {
    add(5, { at: NOW, text: "Laughed at a message", assoc: ["p:0/g4", 2003] });
    expect(await chipIn().it.judge(msg())).toBe("join");
  });

  test("late delivery, or a turn already running: nothing is asked", async () => {
    const late = chipIn({ now: NOW + 5 * min });
    expect(await late.it.judge(msg())).toBe("moved-on");
    const busy = chipIn({ busy: () => true });
    expect(await busy.it.judge(msg())).toBe("busy");
    expect([...late.asked, ...busy.asked]).toEqual([]);
  });

  test("agreeing on the kind is what names it", () => {
    expect(chipInScore([GOOD, { ...GOOD, kind: "sharing" }]).kind).toBeNull();
    expect(chipInScore([GOOD, GOOD])).toMatchObject({ kind: "banter" });
    expect(chipInScore([GOOD, { ...GOOD, unwelcome: 0.9 }]).score).toBeCloseTo(0.7);
  });
});

describe("not getting annoying", () => {
  /** He was let in at row 4 and what followed is up to the test. */
  const earlier = async () => {
    expect(await chipIn().it.judge(msg())).toBe("join");
  };
  /** The same kind of moment, later: four more lines, the last nine seconds old. */
  const later = (minutes: number) => {
    const now = NOW + minutes * min;
    const from = 100 + minutes * 10;
    ["one", "two", "three", "four"].forEach((text, i) =>
      add(from + i, { at: now - 9000 - (3 - i) * 20_000, text, who: 1 + (i % 2) }),
    );
    return { now, m: msg(from + 3) };
  };

  test("waits between them, across a restart", async () => {
    await earlier();
    const soon = later(60);
    // A new instance reads the last one from the log.
    const c = chipIn({ now: soon.now });
    expect(await c.it.judge(soon.m)).toBe("too-soon");
    expect(c.asked).toEqual([]);
    const enough = later(95);
    expect(await chipIn({ now: enough.now }).it.judge(enough.m)).toBe("join");
  });

  test("waits twice as long after one that got nothing back", async () => {
    await earlier();
    add(5, { at: NOW + 10_000, text: "he has a better credit score too", who: 0 });
    add(6, { at: NOW + 30_000, text: "so dinner at 7" });
    const at95 = later(95);
    expect(await chipIn({ now: at95.now }).it.judge(at95.m)).toBe("too-soon");
    const at185 = later(185);
    expect(await chipIn({ now: at185.now }).it.judge(at185.m)).toBe("join");
  });

  test("and the usual time after one that landed", async () => {
    await earlier();
    add(5, { at: NOW + 10_000, text: "he has a better credit score too", who: 0 });
    add(6, { at: NOW + 30_000, text: "Laughed at a message", assoc: ["p:0/g5", 2003] });
    const at95 = later(95);
    expect(await chipIn({ now: at95.now }).it.judge(at95.m)).toBe("join");
  });

  test("a day has a limit", async () => {
    const cfg = { max_per_group_per_day: 1, min_minutes_between: 1 };
    expect(await chipIn({ cfg }).it.judge(msg())).toBe("join");
    const more = later(95);
    expect(await chipIn({ cfg, now: more.now }).it.judge(more.m)).toBe("daily-cap");
    const tomorrow = later(25 * 60);
    expect(await chipIn({ cfg, now: tomorrow.now }).it.judge(tomorrow.m)).toBe("join");
  });

  test("a shadow run's do not hold back the first real one", async () => {
    expect(await chipIn({ cfg: { mode: "shadow" } }).it.judge(msg())).toBe("join");
    expect(await chipIn().it.judge(msg())).toBe("join");
  });

  test("how one went", () => {
    const at = { row: 4, ms: NOW };
    const names = ["edmund"];
    expect(howItWent(chatDb, CREW, at, names)).toBe("silent");
    add(5, { at: NOW + 6 * min, text: "Reminder: bins", who: 0 });
    // Six minutes on, that is something else he said.
    expect(howItWent(chatDb, CREW, at, names)).toBe("silent");
    w.exec(`UPDATE message SET date = ${appleNs(NOW + 20_000)} WHERE ROWID = 5`);
    expect(howItWent(chatDb, CREW, at, names)).toBe("flat");
    add(6, { at: NOW + 30_000, text: "Liked a message", assoc: ["p:0/g3", 2001] });
    expect(howItWent(chatDb, CREW, at, names)).toBe("flat");
    add(7, { at: NOW + 40_000, text: "true", thread: "g5" });
    expect(howItWent(chatDb, CREW, at, names)).toBe("landed");
    w.exec("UPDATE message SET thread_originator_guid = NULL, text = 'lol edmund' WHERE ROWID = 7");
    expect(howItWent(chatDb, CREW, at, names)).toBe("landed");
  });
});

describe("where he may", () => {
  test("only a listed group is ever looked at, and only while the setting is on", async () => {
    for (const cfg of [{ groups: [] }, { mode: "off" }]) {
      const c = chipIn({ cfg: { pause_seconds: 0.01, ...cfg } });
      c.it.consider(msg());
      await Bun.sleep(40);
      expect(c.asked).toEqual([]);
    }
    const c = chipIn({ cfg: { pause_seconds: 0.01 } });
    c.it.consider(msg());
    await Bun.sleep(40);
    expect(c.joined).toHaveLength(1);
  });

  test("every group he answers in, unless some are listed", async () => {
    expect(ConfigSchema.shape.chip_in.parse(undefined).groups).toEqual(["*"]);
    const c = chipIn({ cfg: { pause_seconds: 0.01, groups: ["*"] } });
    c.it.consider({ ...msg(), isGroup: false });
    await Bun.sleep(40);
    expect(c.asked).toEqual([]);
    c.it.consider(msg());
    await Bun.sleep(40);
    expect(c.joined).toHaveLength(1);
  });

  test("a group he may not be in at all stays that way, listed or not", async () => {
    for (const groups of [[CREW], ["*"]]) {
      const c = chipIn({ cfg: { pause_seconds: 0.01, groups }, allowed: ["any;+;other"] });
      c.it.consider(msg());
      await Bun.sleep(40);
      expect(c.asked).toEqual([]);
    }
  });

  test("a message that names him is not one to chip in on", async () => {
    w.exec("UPDATE message SET text = 'edmund?' WHERE ROWID = 4");
    const c = chipIn({ cfg: { pause_seconds: 0.01 } });
    c.it.consider(msg());
    await Bun.sleep(40);
    expect(c.asked).toEqual([]);
  });

  test("each new message starts the pause again", async () => {
    const c = chipIn({ cfg: { pause_seconds: 0.1 } });
    c.it.consider(msg(3));
    c.it.consider(msg(4));
    await Bun.sleep(200);
    expect(c.joined.map((m) => m.rowId)).toEqual([4]);
    c.it.consider(msg(4));
    c.it.stop();
    await Bun.sleep(150);
    expect(c.joined).toHaveLength(1);
  });

  test("the group's own switch holds, and nothing is sent while it is off", async () => {
    setChipInOff(dir, CREW, true);
    const c = chipIn();
    expect(await c.it.judge(msg())).toBe("switched-off");
    expect(c.asked).toEqual([]);
    setChipInOff(dir, CREW, false);
    expect(await c.it.judge(msg())).toBe("join");
  });

  test("a switch file that cannot be read keeps him out of every group", () => {
    mkdirSync(join(dir, "state"));
    writeFileSync(join(dir, "state", "chip-in-off.json"), "{");
    expect(chipInOff(dir, CREW)).toBe(true);
    expect(() => setChipInOff(dir, CREW, false)).toThrow();
  });

  test("the tool switches this group, and exists only where the feature is", async () => {
    const DM = "imessage:dm:+15550100";
    const ctx = (
      cfg?: Record<string, unknown>,
      chat = CREW,
      sessionKey = `imessage:group:${chat}`,
    ) =>
      ({
        config: config(cfg),
        sessionKey,
        chatGuids: [chat],
        dataDir: dir,
      }) as unknown as ToolContext;
    expect(chipInTools(ctx({ mode: "off" }))).toEqual([]);
    expect(chipInTools(ctx({}, "any;+;other"))).toEqual([]);
    expect(chipInTools(ctx({ groups: ["*"] }, "any;+;other"))).toHaveLength(1);
    expect(chipInTools(ctx({ groups: ["*"] }, "any;-;+15550100", DM))).toEqual([]);
    const [tool] = chipInTools(ctx());
    await tool!.handler({ enabled: false });
    expect(chipInOff(dir, CREW)).toBe(true);
    expect(chipInOff(dir, "any;+;other")).toBe(false);
    await tool!.handler({ enabled: true });
    expect(chipInOff(dir, CREW)).toBe(false);
  });
});

describe("the turn it starts", () => {
  const marked = (): InboundMessage => ({ ...msg(), chipIn: { kind: "banter" } });
  const envelope = (messages: InboundMessage[]) =>
    buildEnvelope({ messages, isGroup: true, senderLabel: "Friend", lastInboundMs: null });

  test("passes the second check for his name", () => {
    expect(passesGroupRegate([marked()], [], ["edmund"])).toBe(true);
    expect(passesGroupRegate([msg()], [], ["edmund"])).toBe(false);
  });

  test("tells him nobody asked, and that staying quiet is fine", () => {
    const text = envelope([marked()]);
    expect(text).toContain("Chipping in: nobody said your name");
    expect(text).toContain("They're joking around");
    expect(text).toContain("KEEP_QUIET");
    expect(text).not.toContain("Not named:");
    expect(envelope([msg()])).not.toContain("Chipping in:");
  });

  test("shows him what this group wanted before, and nobody else's", () => {
    const day = 86_400_000;
    const some = (from: number, n: number, line: (i: number) => string | null) =>
      Array.from({ length: n }, (_, i) => ({
        row: from + i,
        ms: NOW - (i + 2) * day,
        before: [`Sam: said ${from + i}`],
        line: line(i),
      }));
    writeChipInExamples(dir, {
      [CREW]: [
        ...some(100, 20, (i) => `ours ${i}`),
        ...some(200, 5, () => null),
        { row: 300, ms: NOW - 1000, before: ["Sam: just now"], line: "the answer" },
      ],
      "any;+;other": some(400, 5, () => "theirs"),
    });
    const at = { row: 900, ms: NOW };
    const shown = chipInExamples(dir, CREW, at);
    expect(shown.filter((l) => l.includes("=> ours"))).toHaveLength(8);
    expect(shown.filter((l) => l.endsWith("=> (nothing)"))).toHaveLength(2);
    expect(shown.join()).not.toContain("theirs");
    // One from the conversation in front of him would be the answer to it.
    expect(shown.join()).not.toContain("the answer");
    expect(chipInExamples(dir, CREW, at)).toEqual(shown);
    expect(chipInExamples(dir, CREW, { ...at, row: 901 })).not.toEqual(shown);
    expect(chipInExamples(dir, "any;+;nobody", at)).toEqual([]);
    expect(chipInExamples(dir, "constructor", at)).toEqual([]);

    const build = (m: InboundMessage) =>
      buildEnvelope({
        messages: [m],
        isGroup: true,
        senderLabel: "Friend",
        lastInboundMs: null,
        chipInExamples: shown,
      });
    expect(build(marked())).toContain(shown[0]!);
    // It is ours, not something they said: a compaction leaves it out.
    expect(outsideAsides(build(marked()))).not.toContain(shown[0]!);
    expect(build(msg())).not.toContain(shown[0]!);
  });

  test("a file of examples that cannot be read costs him the examples, not the turn", () => {
    writeChipInExamples(dir, {});
    writeFileSync(join(dir, "state", "chip-in-examples.json"), "{ not json");
    expect(chipInExamples(dir, CREW, { row: 1, ms: NOW })).toEqual([]);
  });

  test("is an ordinary turn once anybody in it wants him", () => {
    const named = { ...msg(3), text: "edmund settle this" };
    expect(isChipInTurn([marked()])).toBe(true);
    expect(isChipInTurn([marked(), named])).toBe(false);
    expect(isChipInTurn([])).toBe(false);
    expect(envelope([marked(), named])).not.toContain("Chipping in:");
  });

  test("is not replayed after a restart", () => {
    const line = JSON.stringify(toPendingEntry(marked()));
    expect(entryToInbound(parsePendingLine(line)!)!.chipIn).toBeUndefined();
  });

  test("owes nobody anything", () => {
    const inbound = readFileSync(join(import.meta.dir, "../src/boot/wire-inbound.ts"), "utf8");
    const from = inbound.indexOf("const chipIn = new ChipIn({");
    const wiring = inbound.slice(from, inbound.indexOf("\n  });", from));
    // A routing record or an ack is what recovery answers later.
    expect(wiring).toContain("pipeline.enqueue(key, msg)");
    expect(wiring).not.toMatch(/recordRouting|writeInboundAck|routeAccepted/);
    expect(inbound).toContain(
      "if (!addressChecker.consider(msg, routeAccepted)) chipIn.consider(msg);",
    );
    const part = (name: string) =>
      readFileSync(join(import.meta.dir, `../src/channels/turn/${name}.ts`), "utf8");
    expect(part("failed-run")).toContain("isRetryable(result.error) && !isChipInTurn(folded)");
    expect(part("delivery")).toMatch(
      /!chippingIn &&\s+!repliesOnWebsite\(turn\.webTurn\)\s+\? new TypingSession/,
    );
    expect(part("envelope")).toContain("if (iter === 0 && !guest && !chippingIn) {");
  });
});

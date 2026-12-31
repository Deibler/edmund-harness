/**
 * A parked message that was also shown to the running turn, and seen there,
 * belongs to that turn: no follow-up pass and no turn of its own, or the model
 * answers it twice. A failed turn answered nothing, so its parked messages are
 * re-queued whatever was shown.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReplyContext } from "../src/channels/history.ts";
import {
  type PendingEntry,
  drainPending,
  parsePendingLine,
  splitSeenMidTurn,
  writePending,
} from "../src/channels/session-queue.ts";
import { inboundQueryText } from "../src/channels/turn/inbound-text.ts";
import { wantsAutoRecall } from "../src/channels/turn/lookups.ts";
import { midTurnNote } from "../src/claude/mid-turn.ts";
import { lookupReplyContext } from "../src/imessage/reply-lookup.ts";
import type { InboundMessage } from "../src/imessage/types.ts";

const dir = mkdtempSync(join(tmpdir(), "mid-turn-queue-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const KEY = "imessage:group:any;+;chat5550100";
const src = (p: string) => readFileSync(join(import.meta.dir, "..", p), "utf8");

const msg = (rowId: number): InboundMessage => ({
  rowId,
  msgGuid: `G${rowId}`,
  chatIdentifier: "chat5550100",
  chatGuid: "any;+;chat5550100",
  isGroup: true,
  fromHandle: "+15550100021",
  fromMe: false,
  text: `message ${rowId}`,
  timestampMs: 1_761_400_000_000 + rowId,
  attachments: [],
  attachmentTranscripts: {},
  service: "iMessage",
  replyToGuid: null,
});

test("both reply paths resolve a parent only inside the current chat", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE message (guid, text, attributedBody, date, is_from_me, handle_id);
      CREATE TABLE handle (id);
      CREATE TABLE attachment (filename);
      CREATE TABLE message_attachment_join (message_id, attachment_id);
      CREATE TABLE chat (guid);
      CREATE TABLE chat_message_join (chat_id, message_id);
      INSERT INTO message VALUES ('G1', 'Wednesday?', NULL, 0, 1, NULL);
      INSERT INTO chat VALUES ('any;+;chat5550100');
      INSERT INTO chat_message_join VALUES (1, 1);
    `);
    const deps = { chatDb: db, contacts: { label: () => null } };
    const reply = { ...msg(2), replyToGuid: "G1" };
    for (const chatGuid of [reply.chatGuid, "any;+;chat5550200"]) {
      const parent = lookupReplyContext(db as never, "G1", chatGuid);
      const full = buildReplyContext([{ ...reply, chatGuid }], dir, deps as never);
      expect(parent?.text).toBe(chatGuid === reply.chatGuid ? "Wednesday?" : undefined);
      expect(full.get("G1")?.context.text).toBe(parent?.text);
    }
  } finally {
    db.close();
  }
});

test("the running turn sees the exact parent or leaves the entire reply for the envelope", () => {
  const reply = { ...msg(3), replyToGuid: "G1", text: "yes" };
  const first = { ...msg(1), text: "Wednesday?" };
  const second = { ...msg(2), text: "Thursday?" };
  expect(midTurnNote(reply, "Sam", true, first)).toContain('G1, +15550100021) "Wednesday?"');
  expect(midTurnNote({ ...reply, replyToGuid: "G2" }, "Sam", true, second)).toContain(
    'G2, +15550100021) "Thursday?"',
  );
  expect(midTurnNote(reply, "Sam", true, second)).toBeNull();
  expect(midTurnNote(reply, "Sam", true)).toBeNull();
  expect(midTurnNote(reply, "Sam", true, { ...first, attachments: ["picture.jpg"] })).toBeNull();
  expect(midTurnNote(reply, "Sam", true, { ...first, text: "x".repeat(700) })).not.toContain(
    "x".repeat(601),
  );
});

test("identical typed, Apple and newly transcribed questions seed the same lookups", () => {
  const text = "Which venue did we choose?";
  const voice = { ...msg(1), text: "", attachments: ["speech"] };
  const apple = { ...voice, attachmentTranscripts: { speech: text } };
  expect(inboundQueryText([{ ...msg(1), text }], new Map())).toBe(text);
  expect(inboundQueryText([apple], new Map([["speech", "duplicate"]]))).toBe(text);
  expect(inboundQueryText([voice], new Map([["speech", text]]))).toBe(text);
  expect(inboundQueryText([{ ...apple, text: "Hello" }], new Map())).toBe(`Hello ${text}`);
  expect(wantsAutoRecall({ iter: 0, guest: true, onCall: false })).toBe(false);
  expect(wantsAutoRecall({ iter: 0, guest: false, onCall: true })).toBe(false);
});

describe("the parked queue", () => {
  test("keeps the uuid a message was shown under", () => {
    writePending(KEY, msg(1), dir, "u-1");
    writePending(KEY, msg(2), dir);
    const [shown, plain] = drainPending(KEY, dir);
    // The loader rebuilds entries from a fixed field list; a field it does not
    // name is dropped, and every shown message would be answered twice.
    expect(shown?.midTurnUuid).toBe("u-1");
    expect(plain?.midTurnUuid).toBeUndefined();
    expect(parsePendingLine(JSON.stringify(shown))?.midTurnUuid).toBe("u-1");
  });

  test("splits what the turn saw from what it did not", () => {
    const e = (rowId: number, midTurnUuid?: string) =>
      ({ rowId, ...(midTurnUuid ? { midTurnUuid } : {}) }) as PendingEntry;
    const { seen, rest } = splitSeenMidTurn([e(1, "u-1"), e(2, "u-2"), e(3)], new Set(["u-1"]));
    expect(seen.map((x) => x.rowId)).toEqual([1]);
    // Shown but never seen (it missed the turn), and never shown: both stay.
    expect(rest.map((x) => x.rowId)).toEqual([2, 3]);
  });
});

describe("the turn's wiring", () => {
  const turn = src("src/channels/turn.ts");

  test("every success path drains through the seen filter; the failure path does not", () => {
    // Two raw drains: inside drainUnanswered, and handleBatch's finally, which
    // re-queues whatever a failed or aborted turn left parked.
    expect(turn.match(/drainPending\(/g)).toHaveLength(2);
    expect(turn).toMatch(
      /splitSeenMidTurn\(drainPending\(key, config\.paths\.data_dir\), seenMidTurn\)/,
    );
    expect(turn).toMatch(/const leftovers = drainPending\(key, deps\.config\.paths\.data_dir\);/);
    // The tool-only, KEEP_DRAFT, follow-up pass and iteration-cap drains.
    expect(turn.match(/drainUnanswered\(\)/g)).toHaveLength(4);
  });

  test("a turn counts what it saw only when it succeeded", () => {
    const at = turn.indexOf("const result = await modelRun;");
    expect(at).toBeGreaterThan(0);
    const after = turn.slice(at);
    expect(after).toMatch(
      /const seenNow = takeSeenMidTurn\(key\);\s*if \(result\.ok\) for \(const u of seenNow\) seenMidTurn\.add\(u\);/,
    );
  });

  test("the daemon shows a message to the running turn and parks it with its uuid", () => {
    const inbound = src("src/boot/wire-inbound.ts");
    const active = inbound.slice(inbound.indexOf("if (activeSessions.has(key)) {"));
    expect(active).toMatch(
      /const shown =\s*bargeIn \|\| !config\.behavior\.coalesce_pending\s*\? null\s*: showToRunningTurn\(key, msg,/,
    );
    expect(active).toMatch(
      /writePending\(key, msg, config\.paths\.data_dir, shown \?\? undefined\);/,
    );
    expect(active.indexOf("showToRunningTurn(")).toBeLessThan(active.indexOf("writePending("));
  });
});

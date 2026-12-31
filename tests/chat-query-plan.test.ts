/**
 * Reading the newest messages of a conversation must not read all of it.
 *
 * chat.db's join of chats to messages is indexed on (chat_id, message_id), and
 * a query bounded and ordered by the join's own column walks that index and
 * stops at its limit. The same query naming `message.ROWID`, which is the same
 * number, makes SQLite collect the whole conversation and sort it: 90 ms on the
 * longest here against 0.3 (2026-12-31), on the daemon's one thread, several
 * times a turn.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import { candidateReason, lastEngagedRow } from "../src/gating/address-check.ts";
import { ChatDb } from "../src/imessage/db.ts";
import { getRecentMessages } from "../src/imessage/history.ts";
import { searchMessages } from "../src/imessage/search.ts";
import type { InboundMessage } from "../src/imessage/types.ts";

const dir = mkdtempSync(join(tmpdir(), "chat-plan-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CHAT = "any;+;chat1";

/** chat.db as Messages makes it, as far as these queries go. */
function chatDb(): ChatDb {
  const path = join(dir, "chat.db");
  const w = new Database(path, { create: true });
  w.exec("PRAGMA journal_mode = WAL");
  w.exec(`
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL,
      text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER DEFAULT 0,
      handle_id INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0,
      associated_message_guid TEXT, thread_originator_guid TEXT, service TEXT,
      is_sent INTEGER DEFAULT 0, error INTEGER DEFAULT 0);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0,
      PRIMARY KEY (chat_id, message_id));
    CREATE INDEX chat_message_join_idx_message_id_only ON chat_message_join(message_id);
    CREATE INDEX chat_message_join_idx_chat_id ON chat_message_join(chat_id);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename TEXT, mime_type TEXT);
    INSERT INTO chat VALUES (1, '${CHAT}', 43);
    INSERT INTO handle VALUES (1, '+15550100001');
  `);
  for (let i = 1; i <= 50; i++) {
    w.query(
      "INSERT INTO message (guid, text, date, is_from_me, handle_id) VALUES (?, ?, ?, ?, 1)",
    ).run(`m${i}`, `line ${i}`, i * 1_000_000_000, i % 5 === 0 ? 1 : 0);
    w.query("INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)").run(i);
  }
  w.close();
  return new ChatDb(path);
}

describe("the newest messages of a conversation", () => {
  test("are read off the index, and nothing is sorted", () => {
    const db = chatDb();
    const asked: string[] = [];
    const query = db.query.bind(db);
    db.query = ((sql: string) => {
      asked.push(sql);
      return query(sql);
    }) as typeof db.query;

    const config = ConfigSchema.parse({
      self: { handles: [] },
      allowlist: { groups: [CHAT] },
      identity: { names: ["edmund"] },
      paths: { data_dir: dir },
    });
    const lines = getRecentMessages(db, CHAT, 41, 5);
    expect(lines.map((l) => l.text)).toEqual([
      "line 36",
      "line 37",
      "line 38",
      "line 39",
      "line 40",
    ]);
    expect(lastEngagedRow(db, CHAT, 41, config)).toBe(0);
    const hits = searchMessages(db, { chatGuids: [CHAT], query: "line 4", limit: 3 }).hits;
    expect(hits.map((h) => h.rowId)).toEqual([49, 48, 47]);
    candidateReason(
      { chatGuid: CHAT, rowId: 51, isGroup: true, text: "ok", timestampMs: 0 } as InboundMessage,
      db,
      config,
    );

    const newest = asked.filter((sql) => /ORDER BY\s+\S+\s+DESC\s+LIMIT/.test(sql));
    // History, the search's page, the last time he was addressed, his open question.
    expect(newest.length).toBeGreaterThanOrEqual(4);
    for (const sql of newest) {
      const plan = db.db
        .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((r) => r.detail);
      expect({ sql, sorts: plan.filter((d) => d.includes("TEMP B-TREE")) }).toEqual({
        sql,
        sorts: [],
      });
    }
    db.close();
  });
});

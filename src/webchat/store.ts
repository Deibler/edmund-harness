import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openDb } from "../db/open.ts";
import { inThreads, taskOf, threadsOf } from "../sessions/key.ts";
import { slotId } from "./files.ts";
import { chatIdOfGuid } from "./session.ts";
import type { About } from "./wire.ts";

/** Said in the conversation itself, or in the one thread that is asking: another task's words are its own. */
const IN_VIEW = "(instr(session_key, '#task:') = 0 OR session_key = ?)";

/**
 * What was said on the website. chat.db is Messages' own record and holds only
 * what went through Messages, so this side of the conversation is kept here
 * and read together with it (`transcript.ts`).
 *
 * The daemon, the dashboard and each worker's tool server open it at once,
 * each through its own handle.
 */

/** `queued`: the person's message, not yet answered. `settled`: everything else. */
type WebMessageState = "queued" | "settled";

export type StoredFile = { path: string; name: string; bytes: number };

export type WebMessage = {
  id: number;
  guid: string;
  /** The browser's own id for a message it sent; null for a reply. */
  clientId: string | null;
  /** The thread it was said in: the conversation's key, or that of a task in it. */
  sessionKey: string;
  fromMe: boolean;
  fromHandle: string;
  /** Markdown for a reply, plain text for the person. */
  body: string;
  files: StoredFile[];
  atMs: number;
  about: About | null;
};

type Row = {
  id: number;
  guid: string;
  session_key: string;
  chat_guid: string;
  from_me: number;
  from_handle: string;
  body: string;
  files_json: string;
  at_ms: number;
  row_id: number | null;
  client_id: string | null;
  about_json: string | null;
};

/** A message still owed an answer, with what the pipeline needs to run it again. */
export type QueuedWebMessage = WebMessage & { chatGuid: string; rowId: number };

function toMessage(r: Row): WebMessage {
  return {
    id: r.id,
    guid: r.guid,
    clientId: r.client_id,
    sessionKey: r.session_key,
    fromMe: r.from_me === 1,
    fromHandle: r.from_handle,
    body: r.body,
    files: JSON.parse(r.files_json) as StoredFile[],
    atMs: r.at_ms,
    about: readAbout(r),
  };
}

const readAbout = (r: { about_json: string | null } | null): About | null =>
  r?.about_json ? (JSON.parse(r.about_json) as About) : null;

export function webChatDbPath(dataDir: string): string {
  return join(dataDir, "db", "webchat.db");
}

export class WebChatStore {
  readonly db: Database;

  constructor(dataDir: string) {
    this.db = openDb(webChatDbPath(dataDir));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guid TEXT NOT NULL UNIQUE,
        session_key TEXT NOT NULL,
        chat_guid TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        from_me INTEGER NOT NULL,
        from_handle TEXT NOT NULL,
        body TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        at_ms INTEGER NOT NULL,
        row_id INTEGER,
        client_id TEXT,
        about_id TEXT,
        about_json TEXT,
        state TEXT NOT NULL,
        UNIQUE(session_key, client_id)
      );
      CREATE INDEX IF NOT EXISTS messages_chat_idx ON messages(chat_id, at_ms);
      CREATE INDEX IF NOT EXISTS messages_session_idx ON messages(session_key, at_ms);
      CREATE INDEX IF NOT EXISTS messages_state_idx ON messages(state);
      CREATE INDEX IF NOT EXISTS messages_about_idx ON messages(session_key, about_id);
      CREATE TABLE IF NOT EXISTS open_turns (
        session_key TEXT PRIMARY KEY,
        chat_guid TEXT NOT NULL,
        about_json TEXT,
        started_ms INTEGER NOT NULL
      );
    `);
  }

  // --- the person's messages ---

  /**
   * Record a message from the website. `clientId` is the browser's own id for
   * it: a send repeated after a dropped connection finds the first one and
   * `fresh` is false, so it is never answered twice.
   */
  receive(input: {
    sessionKey: string;
    chatGuid: string;
    fromHandle: string;
    body: string;
    files: StoredFile[];
    clientId: string;
    rowId: number;
    atMs: number;
    about?: About | null;
  }): { message: WebMessage; fresh: boolean } {
    const guid = `web-${randomUUID()}`;
    const { changes } = this.db
      .query(
        `INSERT INTO messages
           (guid, session_key, chat_guid, chat_id, from_me, from_handle, body, files_json, at_ms, row_id, client_id, about_id, about_json, state)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
         ON CONFLICT(session_key, client_id) DO NOTHING`,
      )
      .run(
        guid,
        input.sessionKey,
        input.chatGuid,
        chatIdOfGuid(input.chatGuid),
        input.fromHandle,
        input.body,
        JSON.stringify(input.files),
        input.atMs,
        input.rowId,
        input.clientId,
        input.about?.id ?? null,
        input.about ? JSON.stringify(input.about) : null,
      );
    const row = this.db
      .query("SELECT * FROM messages WHERE session_key = ? AND client_id = ?")
      .get(input.sessionKey, input.clientId) as Row;
    return { message: toMessage(row), fresh: changes > 0 };
  }

  settle(guids: readonly string[]): void {
    const state: WebMessageState = "settled";
    const q = this.db.query("UPDATE messages SET state = ? WHERE guid = ?");
    for (const guid of guids) q.run(state, guid);
  }

  /** Messages a stopped daemon never answered, oldest first. */
  queued(sinceMs: number): QueuedWebMessage[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE state = 'queued' AND at_ms >= ? ORDER BY at_ms, id")
      .all(sinceMs) as Row[];
    return rows.map((r) => ({
      ...toMessage(r),
      chatGuid: r.chat_guid,
      rowId: r.row_id ?? 0,
    }));
  }

  // --- the assistant's ---

  /** A reply to something about an agent or a topic is about it too. */
  say(input: {
    sessionKey: string;
    chatGuid: string;
    body: string;
    files?: StoredFile[];
    atMs?: number;
  }): WebMessage {
    const guid = `web-${randomUUID()}`;
    const about = readAbout(
      this.db
        .query("SELECT about_json FROM open_turns WHERE session_key = ?")
        .get(input.sessionKey) as Pick<Row, "about_json"> | null,
    );
    this.db
      .query(
        `INSERT INTO messages
           (guid, session_key, chat_guid, chat_id, from_me, from_handle, body, files_json, at_ms, about_id, about_json, state)
         VALUES (?, ?, ?, ?, 1, '', ?, ?, ?, ?, ?, 'settled')`,
      )
      .run(
        guid,
        input.sessionKey,
        input.chatGuid,
        chatIdOfGuid(input.chatGuid),
        input.body,
        JSON.stringify(input.files ?? []),
        input.atMs ?? Date.now(),
        about?.id ?? null,
        about ? JSON.stringify(about) : null,
      );
    return toMessage(this.db.query("SELECT * FROM messages WHERE guid = ?").get(guid) as Row);
  }

  // --- which turns are answering on the website ---

  /** Read by the tool server, a process of its own, to know where a send belongs. */
  openTurn(sessionKey: string, chatGuid: string, about: About | null = null): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO open_turns (session_key, chat_guid, about_json, started_ms) VALUES (?, ?, ?, ?)",
      )
      .run(sessionKey, chatGuid, about && JSON.stringify(about), Date.now());
  }

  closeTurn(sessionKey: string): void {
    this.db.query("DELETE FROM open_turns WHERE session_key = ?").run(sessionKey);
  }

  closeAllTurns(): void {
    this.db.exec("DELETE FROM open_turns");
  }

  /** The chat guid of the turn answering on the website, or null. */
  openTurnFor(sessionKey: string): string | null {
    const row = this.db
      .query("SELECT chat_guid FROM open_turns WHERE session_key = ?")
      .get(sessionKey) as { chat_guid: string } | null;
    return row?.chat_guid ?? null;
  }

  // --- reading ---

  /** The latest `limit` messages before a moment, oldest first. */
  page(sessionKey: string, beforeMs: number, limit: number): WebMessage[] {
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE session_key = ? AND at_ms < ? ORDER BY at_ms DESC, id DESC LIMIT ?",
      )
      .all(sessionKey, beforeMs, limit) as Row[];
    return rows.reverse().map(toMessage);
  }

  /** The first `limit` messages from a moment on, oldest first. */
  pageAfter(sessionKey: string, fromMs: number, limit: number): WebMessage[] {
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE session_key = ? AND at_ms >= ? ORDER BY at_ms, id LIMIT ?",
      )
      .all(sessionKey, fromMs, limit) as Row[];
    return rows.map(toMessage);
  }

  /** The latest `limit` messages written about an agent or a topic, oldest first. */
  about(sessionKey: string, id: string, limit: number): WebMessage[] {
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE session_key = ? AND about_id = ? ORDER BY at_ms DESC, id DESC LIMIT ?",
      )
      .all(sessionKey, id, limit) as Row[];
    return rows.reverse().map(toMessage);
  }

  /** The latest `limit` messages that carry a file, in the conversation and its tasks, newest first. */
  withFiles(sessionKey: string, limit: number): WebMessage[] {
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE ${inThreads("session_key")} AND files_json != '[]'
         ORDER BY at_ms DESC LIMIT ?`,
      )
      .all(...threadsOf(sessionKey), limit) as Row[];
    return rows.map(toMessage);
  }

  /** The folders of every file in this conversation's messages and its tasks'. */
  fileSlots(sessionKey: string): Set<string> {
    const rows = this.db
      .query(
        `SELECT files_json FROM messages WHERE ${inThreads("session_key")} AND files_json != '[]'`,
      )
      .all(...threadsOf(sessionKey)) as Array<Pick<Row, "files_json">>;
    return new Set(
      rows.flatMap((r) => (JSON.parse(r.files_json) as StoredFile[]).map((f) => slotId(f.path))),
    );
  }

  /**
   * The latest `limit` messages before a moment, by the chat a history reader
   * knows. What was said in a task is left out unless the reader is that task.
   */
  before(chatGuid: string, beforeMs: number, limit: number, reader = ""): WebMessage[] {
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE chat_id = ? AND at_ms < ? AND ${IN_VIEW}
         ORDER BY at_ms DESC, id DESC LIMIT ?`,
      )
      .all(chatIdOfGuid(chatGuid), beforeMs, reader, limit) as Row[];
    return rows.reverse().map(toMessage);
  }

  countBefore(chatGuid: string, beforeMs: number, reader = ""): number {
    const row = this.db
      .query(`SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND at_ms < ? AND ${IN_VIEW}`)
      .get(chatIdOfGuid(chatGuid), beforeMs, reader) as { n: number };
    return row.n;
  }

  /** The latest `limit` messages of a thread's tasks before a moment, or of a task itself. */
  inTasks(sessionKey: string, beforeMs: number, limit: number): WebMessage[] {
    if (taskOf(sessionKey) !== null) return this.page(sessionKey, beforeMs, limit);
    const [, from, to] = threadsOf(sessionKey);
    const rows = this.db
      .query(
        `SELECT * FROM messages WHERE session_key >= ? AND session_key < ? AND at_ms < ?
         ORDER BY at_ms DESC, id DESC LIMIT ?`,
      )
      .all(from, to, beforeMs, limit) as Row[];
    return rows.reverse().map(toMessage);
  }

  /** What was said in a conversation's tasks after `afterId`, oldest first. */
  inTasksAfter(sessionKey: string, afterId: number): WebMessage[] {
    const [, from, to] = threadsOf(sessionKey);
    const rows = this.db
      .query(
        "SELECT * FROM messages WHERE session_key >= ? AND session_key < ? AND id > ? ORDER BY id",
      )
      .all(from, to, afterId) as Row[];
    return rows.map(toMessage);
  }

  /** What was said in one thread after `afterId`, oldest first. */
  after(sessionKey: string, afterId: number, limit: number): WebMessage[] {
    const rows = this.db
      .query("SELECT * FROM messages WHERE session_key = ? AND id > ? ORDER BY id LIMIT ?")
      .all(sessionKey, afterId, limit) as Row[];
    return rows.map(toMessage);
  }

  /** Messages of these chats holding `needle`, newest first, whichever thread they were said in. */
  search(
    chatGuids: readonly string[],
    f: { needle?: string; sinceMs?: number; untilMs?: number; limit: number },
  ): WebMessage[] {
    if (chatGuids.length === 0) return [];
    const ids = chatGuids.map(chatIdOfGuid);
    const rows = this.db
      .query(
        `SELECT * FROM messages
         WHERE chat_id IN (${ids.map(() => "?").join(",")})
           AND at_ms >= ? AND at_ms <= ? AND instr(lower(body), ?) > 0
         ORDER BY at_ms DESC, id DESC LIMIT ?`,
      )
      .all(
        ...ids,
        f.sinceMs ?? 0,
        f.untilMs ?? Number.MAX_SAFE_INTEGER,
        (f.needle ?? "").toLowerCase(),
        f.limit,
      ) as Row[];
    return rows.map(toMessage);
  }

  /** Rows above `afterId`, oldest first: what the recall index reads. */
  rowsAfter(afterId: number, limit: number): Array<WebMessage & { chatGuid: string }> {
    const rows = this.db
      .query("SELECT * FROM messages WHERE id > ? ORDER BY id LIMIT ?")
      .all(afterId, limit) as Row[];
    return rows.map((r) => ({ ...toMessage(r), chatGuid: r.chat_guid }));
  }

  /** The newest id there is: everything said from now on is above it. */
  headId(): number {
    const row = this.db.query("SELECT MAX(id) AS id FROM messages").get() as { id: number | null };
    return row.id ?? 0;
  }

  find(guid: string): WebMessage | null {
    const row = this.db.query("SELECT * FROM messages WHERE guid = ?").get(guid) as Row | null;
    return row ? toMessage(row) : null;
  }

  /** The person's own latest message here, or 0. */
  lastFromPersonMs(sessionKey: string): number {
    const row = this.db
      .query("SELECT MAX(at_ms) AS at FROM messages WHERE session_key = ? AND from_me = 0")
      .get(sessionKey) as { at: number | null };
    return row.at ?? 0;
  }

  /** Erase a conversation's website side, its tasks included. */
  erase(sessionKey: string): number {
    const { changes } = this.db
      .query(`DELETE FROM messages WHERE ${inThreads("session_key")}`)
      .run(...threadsOf(sessionKey));
    return Number(changes);
  }

  close(): void {
    this.db.close();
  }
}

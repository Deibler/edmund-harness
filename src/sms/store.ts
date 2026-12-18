import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../db/open.ts";
import type { HistoryLine } from "../imessage/history.ts";
import { normalizeHandle } from "../sessions/key.ts";

/**
 * SMS persistence — conversation-keyed, so DMs and group texts share one
 * schema instead of groups being bolted onto a handle-keyed table later.
 *
 * `conversation` is the normalized phone number for a DM and the Twilio
 * Conversation SID (`CH…`) for a group. The two value spaces cannot collide
 * (one starts with `+` or a digit, the other with `CH`), and every query in
 * this store takes the conversation id, never a bare handle.
 *
 * Four jobs:
 *
 * **1. The transcript.** chat.db is the system of record for iMessage and
 * knows nothing about Twilio traffic. Without a transcript here, an SMS
 * conversation would present as a cold start on every turn. `recentLines`
 * returns the same `HistoryLine` shape chat.db produces so the envelope
 * renders one way for both channels — including `fromHandle` per group
 * member, which is what makes speaker attribution work in a group text.
 *
 * **2. Consent state.** The legally load-bearing part. Twilio's Advanced
 * Opt-Out answers STOP at the messaging-service layer, but that is THEIR
 * copy of the state and our send path does not consult it. Keeping consent
 * here means the harness refuses on its own — a cron fire or proactive nudge
 * cannot text someone who opted out. A guard taken on one path is not a
 * guard. Consent is per PERSON (handle), not per conversation: STOP from a
 * number silences us to that number everywhere, including in groups.
 *
 * **3. Group membership.** Who is in a Conversation, per Twilio's webhooks.
 * Used to render the participant list and to distinguish "reply to the
 * group" from "reply to the person". Membership rows are upserts from
 * webhook state, never inferences.
 *
 * **4. Webhook idempotency.** Twilio retries any webhook not answered 2xx
 * quickly; a retried inbound must not become a second model turn. Dedup is
 * on Twilio's own message identifier rather than a body hash, because "ok"
 * sent twice on purpose is a real message and must not be swallowed.
 */

/** Rows older than this are pruned from the transcript on open. */
const TRANSCRIPT_TTL_MS = 90 * 24 * 3_600_000;
/** Seen-id rows only need to outlive Twilio's retry window. */
const SEEN_TTL_MS = 24 * 3_600_000;
/** A held text nobody acted on. The operator was told of it when it came. */
const HELD_TTL_MS = 30 * 24 * 3_600_000;

export type SmsDirection = "in" | "out";

export type ConsentVerdict =
  | { allowed: true }
  | { allowed: false; reason: "opted-out"; sinceMs: number };

export type GroupInfo = {
  conversationSid: string;
  friendlyName: string | null;
  /** Normalized phone numbers of the human participants (never our own number). */
  participants: string[];
};

/** A transcript message as the history tools present it. */
/** Why a number may text the line without being in the operator's books. */
export type AdmissionReason = "texted-first" | "operator";

/** A text from a number that was not admitted, kept until someone decides. */
export type HeldText = {
  messageSid: string;
  conversationSid: string;
  handle: string;
  body: string;
  atMs: number;
  /** When the operator was told of it; null until then. */
  notifiedMs: number | null;
};

type HeldRow = {
  message_sid: string;
  conversation_sid: string;
  handle: string;
  body: string;
  at_ms: number;
  notified_ms: number | null;
};

function heldFromRow(r: HeldRow): HeldText {
  return {
    messageSid: r.message_sid,
    conversationSid: r.conversation_sid,
    handle: r.handle,
    body: r.body,
    atMs: r.at_ms,
    notifiedMs: r.notified_ms,
  };
}

/** A conversation and its newest line. */
export type SmsThreadSummary = {
  /** The handle for a DM, the Conversation SID for a group. */
  conversation: string;
  lastAtMs: number;
  lastBody: string;
  lastFromMe: boolean;
  lastFromHandle: string;
  count: number;
};

/** One transcript row as a reader needs it. */
export type SmsThreadRow = {
  id: number;
  atMs: number;
  fromMe: boolean;
  fromHandle: string;
  body: string;
  /** Twilio's id for the message; null for a row recorded without one. */
  messageSid: string | null;
};

type ThreadRow = {
  id: number;
  from_handle: string;
  direction: SmsDirection;
  body: string;
  message_sid: string | null;
  at_ms: number;
};

function threadFromRow(r: ThreadRow): SmsThreadRow {
  return {
    id: r.id,
    atMs: r.at_ms,
    fromMe: r.direction === "out",
    fromHandle: r.from_handle,
    body: r.body,
    messageSid: r.message_sid,
  };
}

export type SmsTranscriptMessage = {
  /** `sms-<Twilio SID>`, or `sms-row-<id>` for a row recorded without one. */
  guid: string;
  timestampMs: number;
  /** Sender for inbound; '' for our own messages. */
  fromHandle: string;
  fromMe: boolean;
  text: string;
};

type TranscriptRow = {
  id: number;
  from_handle: string;
  direction: SmsDirection;
  body: string;
  at_ms: number;
  message_sid: string | null;
};

function toHistoryLine(r: TranscriptRow): HistoryLine {
  return {
    rowId: r.id,
    ...(r.message_sid ? { msgGuid: `sms-${r.message_sid}` } : {}),
    timestampMs: r.at_ms,
    fromHandle: r.from_handle,
    fromMe: r.direction === "out",
    text: r.body,
    isTapback: false,
    tapbackTargetIsMe: false,
    tapbackTargetHandle: "",
  };
}

function toTranscriptMessage(r: TranscriptRow): SmsTranscriptMessage {
  return {
    guid: r.message_sid ? `sms-${r.message_sid}` : `sms-row-${r.id}`,
    timestampMs: r.at_ms,
    fromHandle: r.from_handle,
    fromMe: r.direction === "out",
    text: r.body,
  };
}

export class SmsStore {
  private db: Database;
  private stmtCache = new Map<string, ReturnType<Database["query"]>>();

  private q(sql: string): ReturnType<Database["query"]> {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = this.db.query(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = openDb(join(dataDir, "db", "state.db"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sms_messages (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation TEXT NOT NULL,
        from_handle  TEXT NOT NULL DEFAULT '',
        direction    TEXT NOT NULL CHECK (direction IN ('in','out')),
        body         TEXT NOT NULL,
        message_sid  TEXT,
        at_ms        INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sms_messages_conv_at
        ON sms_messages (conversation, at_ms DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS sms_messages_sid
        ON sms_messages (message_sid) WHERE message_sid IS NOT NULL;

      CREATE TABLE IF NOT EXISTS sms_consent (
        handle       TEXT PRIMARY KEY,
        opted_out    INTEGER NOT NULL DEFAULT 0,
        changed_ms   INTEGER NOT NULL,
        last_keyword TEXT
      );

      CREATE TABLE IF NOT EXISTS sms_groups (
        conversation_sid TEXT PRIMARY KEY,
        friendly_name    TEXT,
        updated_ms       INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sms_group_members (
        conversation_sid TEXT NOT NULL,
        handle           TEXT NOT NULL,
        PRIMARY KEY (conversation_sid, handle)
      );

      CREATE TABLE IF NOT EXISTS sms_conversations (
        conversation_sid TEXT PRIMARY KEY,
        kind             TEXT NOT NULL CHECK (kind IN ('dm','group')),
        peer_handle      TEXT,
        seen_ms          INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sms_spend (
        message_sid  TEXT PRIMARY KEY,
        direction    TEXT NOT NULL CHECK (direction IN ('in','out')),
        counterparty TEXT NOT NULL,
        segments     INTEGER NOT NULL DEFAULT 1,
        est_usd      REAL NOT NULL,
        actual_usd   REAL,
        at_ms        INTEGER NOT NULL,
        reconciled_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS sms_spend_at ON sms_spend (at_ms DESC);

      CREATE TABLE IF NOT EXISTS sms_seen (
        message_sid TEXT PRIMARY KEY,
        at_ms       INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sms_admitted (
        handle TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        by     TEXT,
        at_ms  INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sms_held (
        message_sid      TEXT PRIMARY KEY,
        conversation_sid TEXT NOT NULL,
        handle           TEXT NOT NULL,
        body             TEXT NOT NULL,
        at_ms            INTEGER NOT NULL,
        notified_ms      INTEGER
      );
      CREATE INDEX IF NOT EXISTS sms_held_handle ON sms_held (handle, at_ms);
    `);
    this.prune();
  }

  private prune(): void {
    const now = Date.now();
    this.db.run("DELETE FROM sms_messages WHERE at_ms < ?", [now - TRANSCRIPT_TTL_MS]);
    this.db.run("DELETE FROM sms_seen WHERE at_ms < ?", [now - SEEN_TTL_MS]);
    this.db.run("DELETE FROM sms_held WHERE at_ms < ?", [now - HELD_TTL_MS]);
  }

  // ── idempotency ────────────────────────────────────────────────────────
  /**
   * Claim an inbound message id. True on the FIRST claim, false on a retry.
   * The insert itself is the lock — check-then-insert would leave a window
   * where two concurrent deliveries of one retry both enqueue a turn.
   */
  claimInbound(messageSid: string): boolean {
    if (!messageSid) return true;
    const res = this.db.run("INSERT OR IGNORE INTO sms_seen (message_sid, at_ms) VALUES (?, ?)", [
      messageSid,
      Date.now(),
    ]);
    return res.changes > 0;
  }

  // ── consent (per person, everywhere) ───────────────────────────────────
  setOptedOut(handle: string, keyword: string, atMs = Date.now()): void {
    this.db.run(
      `INSERT INTO sms_consent (handle, opted_out, changed_ms, last_keyword)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(handle) DO UPDATE SET opted_out = 1, changed_ms = ?, last_keyword = ?`,
      [normalizeHandle(handle), atMs, keyword, atMs, keyword],
    );
  }

  setOptedIn(handle: string, keyword: string, atMs = Date.now()): void {
    this.db.run(
      `INSERT INTO sms_consent (handle, opted_out, changed_ms, last_keyword)
       VALUES (?, 0, ?, ?)
       ON CONFLICT(handle) DO UPDATE SET opted_out = 0, changed_ms = ?, last_keyword = ?`,
      [normalizeHandle(handle), atMs, keyword, atMs, keyword],
    );
  }

  isOptedOut(handle: string): boolean {
    const row = this.q("SELECT opted_out FROM sms_consent WHERE handle = ?").get(
      normalizeHandle(handle),
    ) as { opted_out: number } | undefined;
    return row?.opted_out === 1;
  }

  /**
   * May we send to this DM handle right now? Absence of a row means allowed:
   * someone who texted first consented by doing so; this table records only
   * explicit revocation.
   */
  checkConsent(handle: string): ConsentVerdict {
    const row = this.q("SELECT opted_out, changed_ms FROM sms_consent WHERE handle = ?").get(
      normalizeHandle(handle),
    ) as { opted_out: number; changed_ms: number } | undefined;
    if (row?.opted_out === 1) {
      return { allowed: false, reason: "opted-out", sinceMs: row.changed_ms };
    }
    return { allowed: true };
  }

  // ── conversation registry ──────────────────────────────────────────────
  /**
   * What a ConversationSid IS — a DM with one person, or a group. Written on
   * first sight (after one participant fetch) so later webhooks classify
   * without an API round-trip. `peerHandle` is set only for DMs.
   */
  registerConversation(sid: string, kind: "dm" | "group", peerHandle?: string | null): void {
    this.db.run(
      `INSERT INTO sms_conversations (conversation_sid, kind, peer_handle, seen_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_sid) DO UPDATE SET kind = ?, peer_handle = ?`,
      [
        sid,
        kind,
        peerHandle ? normalizeHandle(peerHandle) : null,
        Date.now(),
        kind,
        peerHandle ? normalizeHandle(peerHandle) : null,
      ],
    );
  }

  conversationKind(sid: string): { kind: "dm" | "group"; peerHandle: string | null } | null {
    const row = this.q(
      "SELECT kind, peer_handle FROM sms_conversations WHERE conversation_sid = ?",
    ).get(sid) as { kind: "dm" | "group"; peer_handle: string | null } | undefined;
    return row ? { kind: row.kind, peerHandle: row.peer_handle } : null;
  }

  /** The Conversation that fronts a DM with this handle, if one is known. */
  conversationForDm(handle: string): string | null {
    const row = this.q(
      "SELECT conversation_sid FROM sms_conversations WHERE kind = 'dm' AND peer_handle = ?",
    ).get(normalizeHandle(handle)) as { conversation_sid: string } | undefined;
    return row?.conversation_sid ?? null;
  }

  // ── admission (who may text the line) ──────────────────────────────────
  /**
   * Let a number text the line. Written when the assistant texts someone
   * first (their reply has to reach it) and when the operator says so. The
   * first reason is kept: it is the record of how the door was opened.
   */
  admit(
    handle: string,
    reason: AdmissionReason,
    by: string | null = null,
    atMs = Date.now(),
  ): void {
    this.db.run(
      "INSERT OR IGNORE INTO sms_admitted (handle, reason, by, at_ms) VALUES (?, ?, ?, ?)",
      [normalizeHandle(handle), reason, by, atMs],
    );
  }

  admission(handle: string): { reason: AdmissionReason; by: string | null; atMs: number } | null {
    const row = this.q("SELECT reason, by, at_ms FROM sms_admitted WHERE handle = ?").get(
      normalizeHandle(handle),
    ) as { reason: AdmissionReason; by: string | null; at_ms: number } | undefined;
    return row ? { reason: row.reason, by: row.by, atMs: row.at_ms } : null;
  }

  /** Everyone who shares a group text on this line with `handle`. */
  groupMates(handle: string): string[] {
    const rows = this.q(
      `SELECT DISTINCT other.handle AS handle
         FROM sms_group_members mine
         JOIN sms_group_members other ON other.conversation_sid = mine.conversation_sid
        WHERE mine.handle = ? AND other.handle <> mine.handle`,
    ).all(normalizeHandle(handle)) as { handle: string }[];
    return rows.map((r) => r.handle);
  }

  /** Every group text on this line, newest roster first. */
  listGroups(): GroupInfo[] {
    const rows = this.q(
      "SELECT conversation_sid FROM sms_groups ORDER BY updated_ms DESC",
    ).all() as {
      conversation_sid: string;
    }[];
    return rows.flatMap((r) => this.groupInfo(r.conversation_sid) ?? []);
  }

  // ── threads (for a reader that shows the line as conversations) ────────
  /** Every conversation with a transcript, newest first, with its last line. */
  listThreads(): SmsThreadSummary[] {
    const rows = this.q(
      `SELECT m.conversation AS conversation, m.at_ms AS at_ms, m.body AS body,
              m.direction AS direction, m.from_handle AS from_handle, t.n AS n
         FROM sms_messages m
         JOIN (SELECT conversation, MAX(id) AS last_id, COUNT(*) AS n
                 FROM sms_messages GROUP BY conversation) t
           ON t.last_id = m.id
        ORDER BY m.at_ms DESC`,
    ).all() as {
      conversation: string;
      at_ms: number;
      body: string;
      direction: SmsDirection;
      from_handle: string;
      n: number;
    }[];
    return rows.map((r) => ({
      conversation: r.conversation,
      lastAtMs: r.at_ms,
      lastBody: r.body,
      lastFromMe: r.direction === "out",
      lastFromHandle: r.from_handle,
      count: r.n,
    }));
  }

  /** One page of a conversation, oldest first, ending before row `beforeId`. */
  threadPage(conversation: string, beforeId: number, limit: number): SmsThreadRow[] {
    const rows = this.q(
      `SELECT id, from_handle, direction, body, message_sid, at_ms FROM sms_messages
        WHERE conversation = ? AND id < ? ORDER BY id DESC LIMIT ?`,
    ).all(conversation, beforeId, limit) as ThreadRow[];
    return rows.reverse().map(threadFromRow);
  }

  /** One transcript row by its id, whatever conversation it is in. */
  threadRow(id: number): (SmsThreadRow & { conversation: string }) | null {
    const row = this.q(
      `SELECT id, conversation, from_handle, direction, body, message_sid, at_ms
         FROM sms_messages WHERE id = ?`,
    ).get(id) as (ThreadRow & { conversation: string }) | undefined;
    return row ? { ...threadFromRow(row), conversation: row.conversation } : null;
  }

  /** Transcript rows after row `afterId`, oldest first: the recall indexer's feed. */
  rowsAfter(afterId: number, limit: number): (SmsThreadRow & { conversation: string })[] {
    const rows = this.q(
      `SELECT id, conversation, from_handle, direction, body, message_sid, at_ms
         FROM sms_messages WHERE id > ? ORDER BY id ASC LIMIT ?`,
    ).all(afterId, limit) as (ThreadRow & { conversation: string })[];
    return rows.map((r) => ({ ...threadFromRow(r), conversation: r.conversation }));
  }

  /** When someone first wrote in a conversation after `sinceMs`, or null. */
  firstInboundAfter(conversation: string, sinceMs: number): number | null {
    const row = this.q(
      `SELECT MIN(at_ms) AS at_ms FROM sms_messages
        WHERE conversation = ? AND direction = 'in' AND at_ms > ?`,
    ).get(conversation, sinceMs) as { at_ms: number | null };
    return row.at_ms;
  }

  /**
   * The distinct local days someone wrote on in a conversation since a time,
   * as `YYYY-MM-DD`: the same shape chat.db's engagement query gives, so the
   * two lines' days can be counted as one person's.
   */
  inboundDays(conversation: string, sinceMs: number): string[] {
    const rows = this.q(
      `SELECT DISTINCT date(at_ms / 1000, 'unixepoch', 'localtime') AS day
         FROM sms_messages
        WHERE conversation = ? AND direction = 'in' AND at_ms >= ?
        ORDER BY day`,
    ).all(conversation, sinceMs) as { day: string }[];
    return rows.map((r) => r.day);
  }

  /** When someone first wrote in a conversation, or null. */
  firstInboundMs(conversation: string): number | null {
    const row = this.q(
      "SELECT MIN(at_ms) AS at_ms FROM sms_messages WHERE conversation = ? AND direction = 'in'",
    ).get(conversation) as { at_ms: number | null };
    return row.at_ms;
  }

  /** A conversation between two times, oldest first. */
  threadRange(
    conversation: string,
    sinceMs: number,
    untilMs: number,
    limit = 4000,
  ): SmsThreadRow[] {
    const rows = this.q(
      `SELECT id, from_handle, direction, body, message_sid, at_ms FROM sms_messages
        WHERE conversation = ? AND at_ms >= ? AND at_ms <= ? ORDER BY at_ms, id LIMIT ?`,
    ).all(conversation, sinceMs, untilMs, limit) as ThreadRow[];
    return rows.map(threadFromRow);
  }

  // ── held texts (from a number that is not admitted) ────────────────────
  /** Keep a refused text. True when it is new; a webhook retry is not. */
  hold(t: {
    messageSid: string;
    conversationSid: string;
    handle: string;
    body: string;
    atMs?: number;
  }): boolean {
    const res = this.db.run(
      `INSERT OR IGNORE INTO sms_held (message_sid, conversation_sid, handle, body, at_ms)
       VALUES (?, ?, ?, ?, ?)`,
      [t.messageSid, t.conversationSid, normalizeHandle(t.handle), t.body, t.atMs ?? Date.now()],
    );
    return res.changes > 0;
  }

  /** Held texts, oldest first: one sender's, or everyone's. */
  held(handle?: string): HeldText[] {
    const rows = (
      handle
        ? this.q("SELECT * FROM sms_held WHERE handle = ? ORDER BY at_ms, message_sid").all(
            normalizeHandle(handle),
          )
        : this.q("SELECT * FROM sms_held ORDER BY at_ms, message_sid").all()
    ) as HeldRow[];
    return rows.map(heldFromRow);
  }

  /** When the operator was last told of a held text; 0 when never. */
  lastHeldNoticeMs(): number {
    const row = this.q("SELECT MAX(notified_ms) AS m FROM sms_held").get() as { m: number | null };
    return row.m ?? 0;
  }

  markHeldNotified(messageSids: string[], atMs = Date.now()): void {
    const tx = this.db.transaction(() => {
      for (const sid of messageSids) {
        this.db.run("UPDATE sms_held SET notified_ms = ? WHERE message_sid = ?", [atMs, sid]);
      }
    });
    tx();
  }

  /** Stop holding these: they were handed on, or were not wanted. */
  dropHeld(messageSids: string[]): void {
    const tx = this.db.transaction(() => {
      for (const sid of messageSids) {
        this.db.run("DELETE FROM sms_held WHERE message_sid = ?", [sid]);
      }
    });
    tx();
  }

  // ── groups ─────────────────────────────────────────────────────────────
  /** Replace a group's membership snapshot with webhook truth. */
  upsertGroup(info: GroupInfo, atMs = Date.now()): void {
    const tx = this.db.transaction(() => {
      this.db.run(
        `INSERT INTO sms_groups (conversation_sid, friendly_name, updated_ms) VALUES (?, ?, ?)
         ON CONFLICT(conversation_sid) DO UPDATE SET friendly_name = ?, updated_ms = ?`,
        [info.conversationSid, info.friendlyName, atMs, info.friendlyName, atMs],
      );
      this.db.run("DELETE FROM sms_group_members WHERE conversation_sid = ?", [
        info.conversationSid,
      ]);
      for (const h of info.participants) {
        this.db.run(
          "INSERT OR IGNORE INTO sms_group_members (conversation_sid, handle) VALUES (?, ?)",
          [info.conversationSid, normalizeHandle(h)],
        );
      }
    });
    tx();
  }

  groupInfo(conversationSid: string): GroupInfo | null {
    const g = this.q(
      "SELECT conversation_sid, friendly_name FROM sms_groups WHERE conversation_sid = ?",
    ).get(conversationSid) as
      | { conversation_sid: string; friendly_name: string | null }
      | undefined;
    if (!g) return null;
    const members = this.q(
      "SELECT handle FROM sms_group_members WHERE conversation_sid = ? ORDER BY handle",
    ).all(conversationSid) as { handle: string }[];
    return {
      conversationSid: g.conversation_sid,
      friendlyName: g.friendly_name,
      participants: members.map((m) => m.handle),
    };
  }

  // ── transcript ─────────────────────────────────────────────────────────
  record(params: {
    conversation: string;
    direction: SmsDirection;
    body: string;
    /** Sender handle for inbound; ignored (stored '') for outbound. */
    fromHandle?: string;
    messageSid?: string | null;
    atMs?: number;
  }): void {
    this.db.run(
      `INSERT OR IGNORE INTO sms_messages
         (conversation, from_handle, direction, body, message_sid, at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        params.conversation,
        params.direction === "in" ? normalizeHandle(params.fromHandle ?? "") : "",
        params.direction,
        params.body,
        params.messageSid ?? null,
        params.atMs ?? Date.now(),
      ],
    );
  }

  /**
   * Recent messages in a conversation, oldest → newest, in the shape the
   * envelope's history formatter already understands. `rowId` is this
   * store's autoincrement id; it is never joined against chat.db — the two
   * id spaces stay separate — but `HistoryLine` requires the field and
   * segmentation compares it only within one list.
   */
  recentLines(conversation: string, limit: number): HistoryLine[] {
    return this.linesBefore(conversation, Number.MAX_SAFE_INTEGER, limit);
  }

  /**
   * The `limit` messages strictly before `beforeMs`, oldest → newest. The
   * scroll-back read behind get_thread_context: the history tools used to
   * ask chat.db, which has no rows for a Twilio conversation and so answered
   * "no earlier messages" for a group text with dozens of them.
   */
  linesBefore(conversation: string, beforeMs: number, limit: number): HistoryLine[] {
    const rows = this.q(
      `SELECT id, from_handle, direction, body, at_ms, message_sid FROM sms_messages
       WHERE conversation = ? AND at_ms < ? ORDER BY at_ms DESC, id DESC LIMIT ?`,
    ).all(conversation, beforeMs, Math.max(0, limit)) as TranscriptRow[];
    return rows.reverse().map(toHistoryLine);
  }

  /** How many messages precede `beforeMs` — the "page back further" hint. */
  countBefore(conversation: string, beforeMs: number): number {
    const row = this.q(
      "SELECT COUNT(*) AS n FROM sms_messages WHERE conversation = ? AND at_ms < ?",
    ).get(conversation, beforeMs) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * Transcript rows matching a case-insensitive substring and/or sender,
   * newest first. Outbound rows have no sender handle, so a `sender` filter
   * only ever matches inbound.
   */
  search(
    conversation: string,
    opts: { query?: string; sender?: string; sinceMs?: number; untilMs?: number; limit: number },
  ): SmsTranscriptMessage[] {
    const where = ["conversation = ?"];
    const params: (string | number)[] = [conversation];
    if (opts.query) {
      where.push("LOWER(body) LIKE ? ESCAPE '\\'");
      params.push(`%${opts.query.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (opts.sender) {
      where.push("from_handle = ?");
      params.push(normalizeHandle(opts.sender));
    }
    if (opts.sinceMs !== undefined) {
      where.push("at_ms >= ?");
      params.push(opts.sinceMs);
    }
    if (opts.untilMs !== undefined) {
      where.push("at_ms <= ?");
      params.push(opts.untilMs);
    }
    params.push(Math.max(0, opts.limit));
    const rows = this.q(
      `SELECT id, from_handle, direction, body, at_ms, message_sid FROM sms_messages
       WHERE ${where.join(" AND ")} ORDER BY at_ms DESC, id DESC LIMIT ?`,
    ).all(...params) as TranscriptRow[];
    return rows.map(toTranscriptMessage);
  }

  /** One message by the guid `search` handed out, scoped to its conversation. */
  messageByGuid(conversation: string, guid: string): SmsTranscriptMessage | null {
    const rowId = /^sms-row-(\d+)$/.exec(guid)?.[1];
    const sid = rowId ? null : guid.startsWith("sms-") ? guid.slice("sms-".length) : guid;
    const row = (
      rowId
        ? this.q(
            `SELECT id, from_handle, direction, body, at_ms, message_sid FROM sms_messages
             WHERE conversation = ? AND id = ?`,
          ).get(conversation, Number(rowId))
        : this.q(
            `SELECT id, from_handle, direction, body, at_ms, message_sid FROM sms_messages
             WHERE conversation = ? AND message_sid = ?`,
          ).get(conversation, sid)
    ) as TranscriptRow | undefined;
    return row ? toTranscriptMessage(row) : null;
  }

  /** Unix ms of the last message either way, or null if never. */
  lastMessageMs(conversation: string): number | null {
    const row = this.q("SELECT MAX(at_ms) AS m FROM sms_messages WHERE conversation = ?").get(
      conversation,
    ) as { m: number | null } | undefined;
    return row?.m ?? null;
  }

  // ── cost ledger ────────────────────────────────────────────────────────
  recordSpend(r: {
    messageSid: string;
    direction: SmsDirection;
    counterparty: string;
    segments: number;
    estUsd: number;
    atMs?: number;
  }): void {
    this.db.run(
      `INSERT OR IGNORE INTO sms_spend
         (message_sid, direction, counterparty, segments, est_usd, at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        r.messageSid,
        r.direction,
        normalizeHandle(r.counterparty),
        r.segments,
        r.estUsd,
        r.atMs ?? Date.now(),
      ],
    );
  }

  spendRow(messageSid: string): { estUsd: number; actualUsd: number | null } | null {
    const row = this.q("SELECT est_usd, actual_usd FROM sms_spend WHERE message_sid = ?").get(
      messageSid,
    ) as { est_usd: number; actual_usd: number | null } | undefined;
    return row ? { estUsd: row.est_usd, actualUsd: row.actual_usd } : null;
  }

  reconcileSpend(messageSid: string, actualUsd: number, nowMs = Date.now()): void {
    this.db.run("UPDATE sms_spend SET actual_usd = ?, reconciled_ms = ? WHERE message_sid = ?", [
      actualUsd,
      nowMs,
      messageSid,
    ]);
  }

  /** Totals since `sinceMs`, split by direction, with estimate fallback for
   *  rows whose actual price has not posted yet. */
  spendSummary(sinceMs: number): {
    inCount: number;
    outCount: number;
    totalUsd: number;
    unreconciled: number;
  } {
    const row = this.q(
      `SELECT
         SUM(CASE WHEN direction = 'in' THEN 1 ELSE 0 END)  AS in_count,
         SUM(CASE WHEN direction = 'out' THEN 1 ELSE 0 END) AS out_count,
         SUM(COALESCE(actual_usd, est_usd))                 AS total_usd,
         SUM(CASE WHEN actual_usd IS NULL THEN 1 ELSE 0 END) AS unreconciled
       FROM sms_spend WHERE at_ms >= ?`,
    ).get(sinceMs) as {
      in_count: number | null;
      out_count: number | null;
      total_usd: number | null;
      unreconciled: number | null;
    };
    return {
      inCount: row.in_count ?? 0,
      outCount: row.out_count ?? 0,
      totalUsd: row.total_usd ?? 0,
      unreconciled: row.unreconciled ?? 0,
    };
  }

  close(): void {
    this.db.close();
  }
}

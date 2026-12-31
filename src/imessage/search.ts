import { withoutSignIn } from "../util/sign-in-text.ts";
import type { ChatDb } from "./db.ts";
import { decodeMessageText } from "./decode.ts";

type SearchHit = {
  msgGuid: string;
  rowId: number;
  timestampMs: number;
  fromHandle: string;
  fromMe: boolean;
  text: string;
  hasAttachments: boolean;
};

export type AttachmentHit = {
  msgGuid: string;
  rowId: number;
  timestampMs: number;
  fromHandle: string;
  fromMe: boolean;
  filePath: string;
  mimeType: string;
};

export type MessageDetail = SearchHit & { attachments: Array<{ path: string; mime: string }> };

export type SearchFilters = {
  chatGuids: string[];
  query?: string;
  senderHandle?: string;
  sinceMs?: number;
  untilMs?: number;
  limit: number;
};

export type SearchOutcome = {
  hits: SearchHit[];
  /** Timestamp of the OLDEST message the scan examined; null if none. */
  scannedToMs: number | null;
  /** True when the scan reached the start of the window (sinceMs or the
   *  beginning of history) — "no matches" then really means none. False
   *  means the scan cap ended the search early; older matches may exist
   *  beyond scannedToMs. */
  exhausted: boolean;
};

/** Newest-first page size for the query scan. */
const SCAN_CHUNK = 2000;
/** Hard ceiling on rows decoded per search call. On this machine ~95%
 *  of chat.db rows keep their text ONLY in the attributedBody blob
 *  (m.text NULL), so a SQL LIKE can't see them — text matching requires
 *  decoding rows in JS, and this cap bounds that work. */
const SCAN_CAP = 12_000;

/**
 * Full-text + metadata search across a session's chats.
 *
 * With a query, pages newest-first through the WHOLE filter window
 * (decoding attributedBody rows) until `limit` matches are found, the
 * window is exhausted, or SCAN_CAP rows have been examined. The old
 * implementation fetched only the newest `limit` rows and grepped
 * those — "no matches" for anything older than the last ~50 messages,
 * silently, despite being the prompt's designated first-line recall tool.
 */
export function searchMessages(chatDb: ChatDb, f: SearchFilters): SearchOutcome {
  if (f.chatGuids.length === 0) return { hits: [], scannedToMs: null, exhausted: true };
  const outcome = searchTexts(chatDb, f);
  const side = searchSide(chatDb, f);
  if (side.length === 0) return outcome;
  const hits = [...outcome.hits, ...side]
    .sort((a, b) => b.timestampMs - a.timestampMs)
    .slice(0, f.limit);
  return { ...outcome, hits };
}

/** The same search over what was said outside Messages. */
function searchSide(chatDb: ChatDb, f: SearchFilters): SearchHit[] {
  const found = chatDb.side?.search(f.chatGuids, {
    needle: f.query,
    sinceMs: f.sinceMs,
    untilMs: f.untilMs,
    limit: f.limit,
  });
  const needle = f.query?.toLowerCase() ?? "";
  return (
    (found ?? [])
      .filter((l) => !f.senderHandle || (!l.fromMe && l.fromHandle === f.senderHandle))
      // It was matched as it is stored, and is told with a sign-in code hidden:
      // a line that matched only by its code must not be a hit.
      .filter((l) => l.text.toLowerCase().includes(needle))
      .map((l) => ({
        msgGuid: l.msgGuid ?? "",
        rowId: l.rowId,
        timestampMs: l.timestampMs,
        fromHandle: l.fromHandle,
        fromMe: l.fromMe,
        text: l.text,
        hasAttachments: false,
      }))
  );
}

function searchTexts(chatDb: ChatDb, f: SearchFilters): SearchOutcome {
  if (!f.query) {
    const { sql, params } = buildSearchSql(f, f.limit);
    const rows = chatDb.query<MessageRow>(sql).all(...params);
    const hits = rows.map(rowToHit);
    return {
      hits,
      scannedToMs: hits.length > 0 ? hits[hits.length - 1]!.timestampMs : null,
      exhausted: rows.length < f.limit,
    };
  }

  const needle = f.query.toLowerCase();
  const hits: SearchHit[] = [];
  let scanned = 0;
  let scannedToMs: number | null = null;
  let beforeRowId: number | undefined;
  let exhausted = false;

  while (hits.length < f.limit && scanned < SCAN_CAP) {
    const { sql, params } = buildSearchSql(f, SCAN_CHUNK, beforeRowId);
    const rows = chatDb.query<MessageRow>(sql).all(...params);
    for (const r of rows) {
      const h = rowToHit(r);
      scannedToMs = h.timestampMs;
      if (h.text.toLowerCase().includes(needle)) {
        hits.push(h);
        if (hits.length >= f.limit) break;
      }
    }
    scanned += rows.length;
    if (rows.length < SCAN_CHUNK) {
      exhausted = true;
      break;
    }
    beforeRowId = rows[rows.length - 1]!.row_id;
  }
  return { hits, scannedToMs, exhausted };
}

/** List attachments (images, audio, files) in this session. */
export function listAttachments(
  chatDb: ChatDb,
  f: SearchFilters & { mimePrefix?: string; sentFileKeyword?: string },
): AttachmentHit[] {
  if (f.chatGuids.length === 0) return [];
  const placeholders = f.chatGuids.map(() => "?").join(",");
  const clauses: string[] = [`c.guid IN (${placeholders})`];
  const params: unknown[] = [...f.chatGuids];
  if (f.sinceMs) {
    clauses.push("m.date >= ?");
    params.push(appleNsFromUnixMs(f.sinceMs));
  }
  if (f.untilMs) {
    clauses.push("m.date <= ?");
    params.push(appleNsFromUnixMs(f.untilMs));
  }
  if (f.senderHandle) {
    clauses.push("h.id = ?");
    params.push(f.senderHandle);
  }
  if (f.mimePrefix) {
    clauses.push("a.mime_type LIKE ?");
    params.push(`${f.mimePrefix}%`);
  }
  if (f.sentFileKeyword !== undefined) {
    // Apply direction, successful send and literal keyword before LIMIT.
    // Neither a recent upload nor a failed draft is a prior delivery.
    clauses.push(
      "c.style = 45",
      "m.is_from_me = 1",
      "m.is_sent = 1",
      "m.error = 0",
      "instr(lower(a.filename), lower(?)) > 0",
    );
    params.push(f.sentFileKeyword);
  }
  params.push(f.limit);
  const sql = `
    SELECT m.ROWID AS row_id, m.guid AS msg_guid, m.date AS date_ns,
           m.is_from_me AS from_me, h.id AS from_handle,
           a.filename AS filename, a.mime_type AS mime_type
    FROM message m
    JOIN chat_message_join cmj        ON cmj.message_id = m.ROWID
    JOIN chat c                       ON c.ROWID = cmj.chat_id
    JOIN message_attachment_join maj  ON maj.message_id = m.ROWID
    JOIN attachment a                 ON a.ROWID = maj.attachment_id
    LEFT JOIN handle h                ON h.ROWID = m.handle_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY m.ROWID DESC
    LIMIT ?
  `;
  const rows = chatDb
    .query<MessageRow & { filename: string | null; mime_type: string | null }>(sql)
    .all(...params);
  const home = process.env.HOME ?? "";
  return rows
    .filter((r) => r.filename)
    .map((r) => ({
      msgGuid: r.msg_guid,
      rowId: r.row_id,
      timestampMs: unixMsFromAppleNs(r.date_ns),
      fromHandle: r.from_handle ?? "",
      fromMe: r.from_me === 1,
      filePath: (r.filename ?? "").replace(/^~/, home),
      mimeType: r.mime_type ?? "",
    }));
}

/** One message with its attachment paths. */
export function getMessage(chatDb: ChatDb, msgGuid: string): MessageDetail | null {
  const side = chatDb.side?.find(msgGuid);
  if (side) {
    const { line, files } = side;
    return {
      ...line,
      msgGuid,
      hasAttachments: files.length > 0,
      attachments: files.map((path) => ({ path, mime: "" })),
    };
  }
  const row = chatDb
    .query<MessageRow>(
      `SELECT m.ROWID AS row_id, m.guid AS msg_guid, m.text AS text,
              m.attributedBody AS attributed_body, m.date AS date_ns,
              m.is_from_me AS from_me, h.id AS from_handle
       FROM message m
       LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE m.guid = ? LIMIT 1`,
    )
    .get(msgGuid);
  if (!row) return null;
  const attachments = chatDb
    .query<{ filename: string | null; mime_type: string | null }>(
      `SELECT a.filename, a.mime_type
       FROM attachment a
       JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
       WHERE maj.message_id = ?`,
    )
    .all(row.row_id);
  const home = process.env.HOME ?? "";
  return {
    ...rowToHit({ ...row, has_attachments: attachments.length }),
    attachments: attachments.map((a) => ({
      path: (a.filename ?? "").replace(/^~/, home),
      mime: a.mime_type ?? "",
    })),
  };
}

// ---- internal ----

type MessageRow = {
  row_id: number;
  msg_guid: string;
  text?: string | null;
  attributed_body?: Uint8Array | null;
  date_ns: number;
  from_me: number;
  from_handle: string | null;
  has_attachments?: number;
};

function buildSearchSql(f: SearchFilters, limit: number, beforeRowId?: number) {
  const placeholders = f.chatGuids.map(() => "?").join(",");
  const clauses: string[] = [`c.guid IN (${placeholders})`];
  const params: unknown[] = [...f.chatGuids];
  if (f.sinceMs) {
    clauses.push("m.date >= ?");
    params.push(appleNsFromUnixMs(f.sinceMs));
  }
  if (f.untilMs) {
    clauses.push("m.date <= ?");
    params.push(appleNsFromUnixMs(f.untilMs));
  }
  if (f.senderHandle) {
    clauses.push("h.id = ?");
    params.push(f.senderHandle);
  }
  if (beforeRowId !== undefined) {
    clauses.push("cmj.message_id < ?");
    params.push(beforeRowId);
  }
  params.push(limit);
  const sql = `
    SELECT m.ROWID AS row_id, m.guid AS msg_guid, m.text AS text,
           m.attributedBody AS attributed_body, m.date AS date_ns,
           m.is_from_me AS from_me, h.id AS from_handle,
           (SELECT COUNT(*) FROM message_attachment_join WHERE message_id = m.ROWID) AS has_attachments
    FROM message m
    JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
    JOIN chat c                ON c.ROWID = cmj.chat_id
    LEFT JOIN handle h         ON h.ROWID = m.handle_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY cmj.message_id DESC
    LIMIT ?
  `;
  return { sql, params };
}

function rowToHit(r: MessageRow): SearchHit {
  return {
    msgGuid: r.msg_guid,
    rowId: r.row_id,
    timestampMs: unixMsFromAppleNs(r.date_ns),
    fromHandle: r.from_handle ?? "",
    fromMe: r.from_me === 1,
    // Before any match: a search that can find a sign-in code letter by letter gives it away.
    text: withoutSignIn(
      decodeMessageText(r.text ?? null, r.attributed_body ?? null),
      r.from_me === 1,
    ),
    hasAttachments: (r.has_attachments ?? 0) > 0,
  };
}

function appleNsFromUnixMs(ms: number): number {
  return (ms - 978_307_200_000) * 1_000_000;
}
function unixMsFromAppleNs(ns: number): number {
  return Math.floor(ns / 1_000_000) + 978_307_200_000;
}

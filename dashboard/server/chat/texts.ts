import { ChatDb } from "../../../src/imessage/db.ts";
import { decodeMessageText } from "../../../src/imessage/decode.ts";
import { stripAssocPrefix, tapbackGlyph } from "../../../src/imessage/reactions.ts";

/**
 * A conversation's texts as Messages shows them: words, files, tapbacks and
 * what each one replies to. The model's own history reader keeps only words,
 * which is enough to remember by and not enough to look at.
 */

export type TextFile = { id: number; path: string | null; name: string; bytes: number };

export type Text = {
  guid: string;
  atMs: number;
  /** Null when Edmund sent it. */
  handle: string | null;
  text: string;
  files: TextFile[];
  reactions: Array<{ glyph: string; handle: string | null }>;
  replyTo: { handle: string | null; text: string } | null;
};

export type TextWindow = {
  chatGuids: readonly string[];
  /** The latest `limit` before this moment. */
  beforeMs?: number;
  /** Of those, none from before this one. */
  sinceMs?: number;
  /** Or the first `limit` after this one. */
  afterMs?: number;
  limit: number;
};

type Row = {
  row_id: number;
  guid: string;
  text: string | null;
  body: Uint8Array | null;
  date_ns: number;
  from_me: number;
  handle: string | null;
  reply_guid: string | null;
};

/** Later than any message: 2096. */
const FAR_MS = 4_000_000_000_000;
const toNs = (ms: number) => (ms - ChatDb.APPLE_EPOCH_MS) * ChatDb.NS_PER_MS;
const marks = (list: readonly unknown[]) => list.map(() => "?").join(",");
/** Messages puts this character where a file sits in the text. */
const FILE_MARK = /\uFFFC/g;

/** Tapbacks, stickers and poll votes point at another message; 2 and 3 are link previews. */
const windowSql = (order: "ASC" | "DESC") => `
  SELECT m.ROWID AS row_id, m.guid AS guid, m.text AS text, m.attributedBody AS body,
         cmj.message_date AS date_ns, m.is_from_me AS from_me, h.id AS handle,
         m.thread_originator_guid AS reply_guid
  FROM chat c
  JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
  JOIN message m             ON m.ROWID = cmj.message_id
  LEFT JOIN handle h         ON h.ROWID = m.handle_id
  WHERE c.guid = ? AND cmj.message_date >= ? AND cmj.message_date < ?
    AND m.item_type = 0 AND COALESCE(m.associated_message_type, 0) < 1000
    AND NOT (m.is_from_me = 1 AND m.error != 0)
  ORDER BY cmj.message_date ${order} LIMIT ?
`;

/** Oldest first. A person's one-to-one can be several chats in chat.db: one per address. */
export function readTexts(chatDb: ChatDb, w: TextWindow): Text[] {
  const forward = w.afterMs !== undefined;
  const from = w.afterMs ?? w.sinceMs ?? 0;
  const until = w.beforeMs ?? FAR_MS;
  const rows = w.chatGuids
    .flatMap((guid) =>
      chatDb
        .query<Row>(windowSql(forward ? "ASC" : "DESC"))
        .all(guid, toNs(from), toNs(until), w.limit),
    )
    .sort((a, b) => a.date_ns - b.date_ns || a.row_id - b.row_id);
  const kept = forward ? rows.slice(0, w.limit) : rows.slice(-w.limit);
  const files = filesOf(chatDb, kept);
  const reactions = reactionsTo(chatDb, kept);
  const originals = originalsOf(chatDb, kept);
  return (
    kept
      .map((r) => ({
        guid: r.guid,
        atMs: ChatDb.appleNsToUnixMs(r.date_ns),
        handle: r.from_me ? null : r.handle,
        text: wordsOf(r),
        files: files.get(r.row_id) ?? [],
        reactions: reactions.get(r.guid) ?? [],
        replyTo: r.reply_guid ? (originals.get(r.reply_guid) ?? null) : null,
      }))
      // An unsent message keeps its row and loses its words.
      .filter((t) => t.text || t.files.length > 0)
  );
}

const wordsOf = (r: Pick<Row, "text" | "body">) =>
  decodeMessageText(r.text, r.body).replace(FILE_MARK, "").trim();

type FileRow = {
  message_id: number;
  id: number;
  path: string | null;
  name: string | null;
  bytes: number | null;
};

function filesOf(chatDb: ChatDb, rows: Row[]): Map<number, TextFile[]> {
  const out = new Map<number, TextFile[]>();
  if (rows.length === 0) return out;
  const found = chatDb
    .query<FileRow>(
      `SELECT maj.message_id, a.ROWID AS id, a.filename AS path, a.transfer_name AS name,
              a.total_bytes AS bytes
       FROM message_attachment_join maj JOIN attachment a ON a.ROWID = maj.attachment_id
       WHERE maj.message_id IN (${marks(rows)}) ORDER BY a.ROWID`,
    )
    .all(...rows.map((r) => r.row_id));
  for (const f of found) {
    const name = f.name ?? f.path?.slice(f.path.lastIndexOf("/") + 1) ?? "file";
    // What a link preview is drawn from, not something anyone sent.
    if (`${f.path}${name}`.includes(".pluginPayloadAttachment")) continue;
    const list = out.get(f.message_id) ?? [];
    list.push({ id: f.id, path: f.path, name, bytes: f.bytes ?? 0 });
    out.set(f.message_id, list);
  }
  return out;
}

type ReactionRow = {
  target: string;
  type: number;
  emoji: string | null;
  from_me: number;
  handle: string | null;
};

/** A tapback is a message of its own, aimed at the whole target (`bp:`) or one part (`p:0/`). */
const aimedAt = (guid: string) => [guid, `bp:${guid}`, `p:0/${guid}`, `p:1/${guid}`, `p:2/${guid}`];

function reactionsTo(chatDb: ChatDb, rows: Row[]): Map<string, Text["reactions"]> {
  if (rows.length === 0) return new Map();
  const targets = rows.flatMap((r) => aimedAt(r.guid));
  const found = chatDb
    .query<ReactionRow>(
      `SELECT m.associated_message_guid AS target, m.associated_message_type AS type,
              m.associated_message_emoji AS emoji, m.is_from_me AS from_me, h.id AS handle
       FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE m.associated_message_guid IN (${marks(targets)})
         AND m.associated_message_type BETWEEN 2000 AND 3999
       ORDER BY m.date`,
    )
    .all(...targets);
  // Each person has one at a time; 3000 and up takes it back.
  const latest = new Map<string, Map<string | null, string>>();
  for (const r of found) {
    const guid = stripAssocPrefix(r.target);
    const by = latest.get(guid) ?? new Map<string | null, string>();
    const handle = r.from_me ? null : r.handle;
    if (r.type >= 3000) by.delete(handle);
    else by.set(handle, r.emoji ?? tapbackGlyph(r.type));
    latest.set(guid, by);
  }
  return new Map(
    [...latest].map(([guid, by]) => [guid, [...by].map(([handle, glyph]) => ({ handle, glyph }))]),
  );
}

function originalsOf(chatDb: ChatDb, rows: Row[]): Map<string, NonNullable<Text["replyTo"]>> {
  const guids = [...new Set(rows.flatMap((r) => r.reply_guid ?? []))];
  if (guids.length === 0) return new Map();
  const found = chatDb
    .query<Pick<Row, "guid" | "text" | "body" | "from_me" | "handle">>(
      `SELECT m.guid AS guid, m.text AS text, m.attributedBody AS body, m.is_from_me AS from_me,
              h.id AS handle
       FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE m.guid IN (${marks(guids)})`,
    )
    .all(...guids);
  return new Map(
    found.map((r) => [
      r.guid,
      { handle: r.from_me ? null : r.handle, text: wordsOf(r).slice(0, 200) || "a file" },
    ]),
  );
}

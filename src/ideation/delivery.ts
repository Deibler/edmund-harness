import type { ChatDb } from "../imessage/db.ts";
import { decodeMessageText } from "../imessage/decode.ts";
import { isEdition } from "./edition.ts";
import type { IdeationStore } from "./store.ts";

/**
 * Whether Edmund actually sent a page's link, read from chat.db and not from
 * "sent": a page counts as delivered once one of his own messages in that
 * person's chat, written after the page was announced to him, contains its
 * address. A page he chose not to send (KEEP_QUIET) simply never is.
 */

const APPLE_EPOCH_MS = 978_307_200_000;

export function sweepDeliveries(
  store: IdeationStore,
  chatDb: ChatDb,
  sessionKey: string,
  chatGuids: string[],
): number {
  const waiting = store.listUndelivered().filter((i) => i.sessionKey === sessionKey);
  if (waiting.length === 0 || chatGuids.length === 0) return 0;
  const since = Math.min(...waiting.map((i) => i.announcedMs ?? Number.MAX_SAFE_INTEGER));
  // An old offer can precede thousands of messages in a busy room. Start at
  // each edition's own handoff so an older offer cannot hide a newer send.
  const read = chatDb.query<{ text: string | null; ab: Uint8Array | null; date_ns: number }>(
    `SELECT m.text AS text, m.attributedBody AS ab, m.date AS date_ns
         FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
        WHERE c.guid IN (${chatGuids.map(() => "?").join(",")})
          AND m.is_from_me = 1 AND m.date >= ?
        ORDER BY m.date, m.ROWID
        LIMIT 500 OFFSET ?`,
  );
  const batch = (start: number, offset: number) =>
    read.all(...chatGuids, (start - APPLE_EPOCH_MS) * 1_000_000, offset);
  const rows = batch(since, 0);
  let found = 0;
  for (const i of waiting) {
    const matches = (r: (typeof rows)[number]) => {
      const at = Math.floor(r.date_ns / 1_000_000) + APPLE_EPOCH_MS;
      return at >= (i.announcedMs ?? 0) && decodeMessageText(r.text, r.ab).includes(`/i/${i.id}`);
    };
    let hit = rows.find(matches);
    if (!hit && isEdition(i) && rows.length === 500) {
      for (let offset = i.announcedMs === since ? 500 : 0; !hit; offset += 500) {
        const more = batch(i.announcedMs ?? since, offset);
        hit = more.find(matches);
        if (more.length < 500) break;
      }
    }
    if (hit) {
      store.markDelivered(i.id, Math.floor(hit.date_ns / 1_000_000) + APPLE_EPOCH_MS);
      found++;
    }
  }
  return found;
}

/** Did they write in this chat (a message or a reaction) between the two times? */
export function repliedBetween(
  chatDb: ChatDb,
  chatGuids: string[],
  fromMs: number,
  toMs: number,
): boolean {
  if (chatGuids.length === 0) return false;
  const r = chatDb
    .query<{ n: number }>(
      `SELECT 1 AS n FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
        WHERE c.guid IN (${chatGuids.map(() => "?").join(",")})
          AND m.is_from_me = 0 AND m.date > ? AND m.date <= ?
        LIMIT 1`,
    )
    .get(...chatGuids, (fromMs - APPLE_EPOCH_MS) * 1_000_000, (toMs - APPLE_EPOCH_MS) * 1_000_000);
  return r !== null;
}

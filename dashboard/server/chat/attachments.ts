import { type Stats, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { ChatDb } from "../../../src/imessage/db.ts";
import { receivedCopies } from "../../../src/persona/media-paths.ts";
import { sandboxDir } from "../../../src/persona/sandbox.ts";
import { SentFiles } from "../../../src/webchat/sent-files.ts";
import { resolveWithin } from "../services/mediaIndex.ts";
import type { Conversation } from "./conversation.ts";
import type { ChatDeps } from "./deps.ts";
import type { TextFile } from "./texts.ts";

/**
 * The files that went through Messages, and where each one is on this Mac.
 *
 * Messages gives the data back to iCloud after a day or two, so its own folder
 * is only the first place to look. What a person sent was copied to their
 * folder when it arrived; what Edmund sent is noted with the original's path.
 */

/** Which text a file came in: enough to find it by. */
type Sending = { atMs: number; fromEdmund: boolean };
export type SentFile = TextFile & Sending;

type Row = {
  id: number;
  path: string | null;
  name: string | null;
  bytes: number | null;
  date_ns: number;
  from_me: number;
};

const COLUMNS = `
  a.ROWID AS id, a.filename AS path, a.transfer_name AS name, a.total_bytes AS bytes,
  cmj.message_date AS date_ns, m.is_from_me AS from_me
`;
/**
 * CROSS JOIN keeps SQLite to this order. Left to itself it reads every message
 * of the conversation to find the few with a file, and a message is a page of
 * the disk; whether one has a file is in an index.
 */
const OF_A_CHAT = `
  FROM chat c
  CROSS JOIN chat_message_join cmj       ON cmj.chat_id = c.ROWID
  CROSS JOIN message_attachment_join maj ON maj.message_id = cmj.message_id
  CROSS JOIN message m                   ON m.ROWID = maj.message_id
  CROSS JOIN attachment a                ON a.ROWID = maj.attachment_id
`;
const OF_A_FILE = `
  FROM attachment a
  JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
  JOIN chat_message_join cmj       ON cmj.message_id = maj.message_id
  JOIN chat c                      ON c.ROWID = cmj.chat_id
  JOIN message m                   ON m.ROWID = maj.message_id
`;
/** Not what a link preview is drawn from, and not a sticker put on another message. */
const SENT_AS_A_FILE = `
  a.filename NOT LIKE '%.pluginPayloadAttachment'
  AND COALESCE(m.associated_message_type, 0) < 1000
  AND NOT (m.is_from_me = 1 AND m.error != 0)
`;

const fileIn = (r: Row): SentFile => ({
  id: r.id,
  path: r.path,
  name: r.name ?? r.path?.slice(r.path.lastIndexOf("/") + 1) ?? "file",
  bytes: r.bytes ?? 0,
  atMs: ChatDb.appleNsToUnixMs(r.date_ns),
  fromEdmund: r.from_me === 1,
});
const marks = (list: readonly unknown[]) => list.map(() => "?").join(",");

/** A place a file may be. An original worked on since is not the one that was sent. */
type Place = { path: string; bytes?: number; atMs?: number };
const QUIET = { throwIfNoEntry: false } as const;
const isRight = (found: Stats | undefined, { bytes, atMs }: Place): boolean =>
  found?.isFile() === true &&
  (bytes === undefined || found.size === bytes) &&
  (atMs === undefined || found.mtimeMs <= atMs);

/** How long an answer holds: Messages takes files away over days, and gives none back. */
const HERE_MS = 30 * 60_000;
const GONE_MS = 5 * 60_000;

export class Attachments {
  private readonly sent: SentFiles;
  /** The one folder a path that Messages recorded may point into. */
  private readonly folder: string;
  private readonly known = new Map<string, { here: boolean; until: number }>();

  constructor(private readonly deps: ChatDeps) {
    this.sent = new SentFiles(deps.store.db);
    this.folder = resolve(dirname(deps.config.paths.chat_db), "Attachments");
  }

  /** The conversation's newest files, the latest first. */
  latest(of: Conversation, limit: number): SentFile[] {
    if (of.chatGuids.length === 0) return [];
    return this.deps.chatDb
      .query<Row>(
        `SELECT ${COLUMNS} ${OF_A_CHAT}
         WHERE c.guid IN (${marks(of.chatGuids)}) AND ${SENT_AS_A_FILE}
         ORDER BY cmj.message_date DESC LIMIT ?`,
      )
      .all(...of.chatGuids, limit)
      .map(fileIn);
  }

  /** One file of the conversation, or null when it is not in it. */
  find(of: Conversation, id: number): SentFile | null {
    if (of.chatGuids.length === 0) return null;
    const row = this.deps.chatDb
      .query<Row>(`SELECT ${COLUMNS} ${OF_A_FILE}
         WHERE a.ROWID = ? AND c.guid IN (${marks(of.chatGuids)}) LIMIT 1`)
      .get(id, ...of.chatGuids);
    return row ? fileIn(row) : null;
  }

  /** Where it can be read from now, or null when only Messages can fetch it. */
  locate(of: Conversation, file: SentFile): string | null {
    return this.places(of, file).find((p) => isRight(statSync(p.path, QUIET), p))?.path ?? null;
  }

  /** Whether it can be read from now, as far as was seen lately. */
  isHere(of: Conversation, file: SentFile): boolean {
    return this.remembered(of, file) ?? this.remember(of, file, this.locate(of, file) !== null);
  }

  /**
   * Which of these can be read from now. Asked of the disk all at once and off
   * the server's one thread, then remembered for a while: one at a time, 600
   * files on a busy drive held up every page on the site for four seconds.
   */
  async here(of: Conversation, files: readonly SentFile[]): Promise<Set<number>> {
    const known = await Promise.all(
      files.map(async (f) => {
        return this.remembered(of, f) ?? this.remember(of, f, await this.exists(of, f));
      }),
    );
    return new Set(files.filter((_, i) => known[i]).map((f) => f.id));
  }

  private remembered(of: Conversation, { id }: SentFile): boolean | undefined {
    const known = this.known.get(`${of.sessionKey}/${id}`);
    return known && known.until > Date.now() ? known.here : undefined;
  }

  private remember(of: Conversation, { id }: SentFile, here: boolean): boolean {
    const until = Date.now() + (here ? HERE_MS : GONE_MS);
    this.known.set(`${of.sessionKey}/${id}`, { here, until });
    return here;
  }

  private async exists(of: Conversation, file: SentFile): Promise<boolean> {
    for (const place of this.places(of, file)) {
      if (isRight(await stat(place.path).catch(() => undefined), place)) return true;
    }
    return false;
  }

  private places(of: Conversation, file: SentFile): Place[] {
    if (!file.path) return [];
    const own = resolveWithin(file.path.replace(/^~(?=\/)/, homedir()), this.folder);
    const places: Place[] = own ? [{ path: own }] : [];
    if (file.fromEdmund) {
      const { name, bytes } = file;
      const originals = this.sent.places(of.sessionKey, name, bytes);
      return [...places, ...originals.map((o) => ({ ...o, bytes }))];
    }
    const theirs = sandboxDir(of.sessionKey);
    const copies = receivedCopies(theirs, file.path, new Date(file.atMs)).filter((c) =>
      resolveWithin(c, theirs),
    );
    // Messages' own figure tells two of one name apart, but is off for one photo in six.
    const { bytes } = file;
    const exact = bytes ? copies.slice(0, 3).map((path) => ({ path, bytes })) : [];
    return [...places, ...exact, ...copies.slice(0, 1).map((path) => ({ path }))];
  }
}

export const attachmentUrl = (id: number) => `/files/text/${id}`;

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { isAssistantMentioned } from "../../../src/gating/allowlist.ts";
import {
  editionAllowed,
  editionAudience,
  editionPreferences,
} from "../../../src/ideation/edition.ts";
import { ChatDb } from "../../../src/imessage/db.ts";
import { decodeMessageText } from "../../../src/imessage/decode.ts";
import { readPersonFile } from "../../../src/persona/crud.ts";
import { readGroupFile } from "../../../src/persona/groups.ts";
import { AddressBook } from "../../../src/sessions/address-book.ts";
import { ContactBook } from "../../../src/sessions/contacts.ts";
import {
  chatIdFromKey,
  dmKeyFor,
  isDmSession,
  isGroupSession,
  isSmsSession,
  normalizeHandle,
} from "../../../src/sessions/key.ts";
import { chatGuidsForSession } from "../../../src/sessions/session-scope.ts";
import { smsKeyFor } from "../../../src/sms/session.ts";
import { easternDate, homeWallClockMs } from "../../../src/util/clock.ts";
import type { Line } from "./stats.ts";
import { type Year, directDays, safeExcerpt } from "./story.ts";

const DAY = 86_400_000;
type Thresholds = Pick<
  Config["announcements"],
  "min_active_days" | "min_tenure_days" | "window_days"
>;

// Recent use is a recommendation. Permission and enough material for the
// ten-chapter story are separate requirements for every run.
export function activity(lines: Line[], cfg: Thresholds, now: number, createdAt = now) {
  const today = Date.parse(easternDate(new Date(now)));
  const days = directDays(lines.filter((m) => m.at <= now));
  const recent = days.filter((d) => Date.parse(d) > today - cfg.window_days * DAY).length;
  const since = Math.min(
    days.length ? Date.parse(days[0]!) : today,
    Date.parse(easternDate(new Date(createdAt))),
  );
  return {
    recent,
    recommended:
      !!days.length && today - since >= cfg.min_tenure_days * DAY && recent >= cfg.min_active_days,
  };
}

function assess(
  lines: Line[],
  start: number,
  until: number,
  cfg: Thresholds,
  now: number,
  createdAt: number,
) {
  const within = lines.filter((m) => m.at >= start && m.at <= until);
  const { recent, recommended } = activity(lines, cfg, now, createdAt);
  const usable = within.filter((m) => !m.fromMe && safeExcerpt(m.text));
  const days = directDays(usable);
  const months = new Set(days.map((d) => d.slice(0, 7))).size;
  const otherReason = !recommended
    ? recent < cfg.min_active_days
      ? `${recent} active days in the last ${cfg.window_days}`
      : `Less than ${cfg.min_tenure_days} days of history`
    : months < 3
      ? "Fewer than three active months"
      : undefined;
  const insufficient =
    usable.length < 6 || days.length < 3
      ? "Needs six usable messages across at least three days"
      : undefined;
  return { within, stats: { recent, yearDays: days.length, months, otherReason, insufficient } };
}

function inDatabase<T>(path: string, read: (db: Database) => T) {
  const db = new Database(path, { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

// Use the index, never recurse through raw files. Project names and summaries
// help the writer find promising threads. They cannot serve as quote evidence.
function context(
  config: Config,
  guids: string[],
  sessionKey: string,
  start: number,
  until: number,
) {
  const sources: string[] = [];
  const index = resolve(config.paths.data_dir, "db", config.memory_recall.index_db);
  if (config.memory_recall.enabled && existsSync(index)) {
    inDatabase(index, (db) => {
      const rows = db
        .query<{ kind: string; ref: string; summary: string | null }, [string, number, number]>(
          `SELECT kind,ref,CASE WHEN kind='summary' THEN text END AS summary
           FROM rows WHERE chat_guid IN (SELECT value FROM json_each(?))
           AND ts BETWEEN ? AND ? AND kind IN ('artifact','summary')`,
        )
        .iterate(JSON.stringify(guids), start, until);
      const folders = new Set<string>();
      for (const row of rows) {
        if (row.summary) sources.push(safeExcerpt(row.summary));
        const folder = row.ref.match(
          /^artifact:sandbox\/(?:dm|group)_[^/]+\/([a-z][\w-]{2,55})\//i,
        )?.[1];
        if (
          folder &&
          !/^(persona|cloudflare|tmp|logs|media|cache|node_modules|downloads|sessions|skills|browser|agents|data)$/i.test(
            folder,
          ) &&
          safeExcerpt(folder)
        )
          folders.add(folder);
      }
      sources.push(...[...folders].sort());
    });
  }
  const ideas = join(config.paths.data_dir, "db", "ideations.db");
  if (existsSync(ideas))
    inDatabase(ideas, (db) => {
      const pages = db
        .query<{ title: string; pitch: string }, [string, number, number]>(
          "SELECT title,pitch FROM ideations WHERE session_key=? AND delivered_ms BETWEEN ? AND ? AND status='ready'",
        )
        .all(sessionKey, start, until);
      for (const p of pages) sources.push(safeExcerpt(`${p.title} ${p.pitch}`));
    });
  const notes =
    (isGroupSession(sessionKey)
      ? readGroupFile(
          isSmsSession(sessionKey) ? `sms:${chatIdFromKey(sessionKey)}` : chatIdFromKey(sessionKey),
        )
      : readPersonFile(chatIdFromKey(sessionKey))
    )?.body ?? "";
  return { notes: safeExcerpt(notes), projects: sources.filter(Boolean) };
}

export function target(config: Config, raw: string, book: ContactBook) {
  if (isGroupSession(raw)) {
    if (!editionAllowed(config, book, raw))
      throw new Error("This group is not enabled for personal pages.");
    return raw;
  }
  const sms = raw.startsWith("sms:dm:");
  const handle = normalizeHandle(sms || isDmSession(raw) ? chatIdFromKey(raw) : raw);
  if (!/^(?:\+?\d{8,15}|[^\s/:@]+@[^\s/:@]+)$/.test(handle) || (sms && handle.includes("@")))
    throw new Error("Choose a single DM handle.");
  const key = sms ? smsKeyFor(handle) : dmKeyFor(book.canon(handle));
  if (!editionAllowed(config, book, key))
    throw new Error("This conversation is not enabled for personal pages.");
  return key;
}

function eligibleSession(db: Database, sessionKey: string, now: number) {
  const session = db
    .query<{ created_at: number }, [string, number]>(
      "SELECT created_at FROM sessions WHERE session_key=? AND is_group=? AND last_inbound_ms>0",
    )
    .get(sessionKey, Number(isGroupSession(sessionKey)));
  if (!session) throw new Error("No active Edmund conversation.");
  const prefs = editionPreferences(db, sessionKey, now);
  if (isGroupSession(sessionKey) && isSmsSession(sessionKey)) {
    const members = db
      .query<{ handle: string; opted: number | null }, [string]>(
        "SELECT m.handle,c.opted_out opted FROM sms_group_members m LEFT JOIN sms_consent c ON c.handle=m.handle WHERE m.conversation_sid=?",
      )
      .all(chatIdFromKey(sessionKey));
    if (!members.length || members.some((m) => m.opted))
      throw new Error("Group texting is unavailable.");
  }
  if (
    isSmsSession(sessionKey) &&
    db
      .query("SELECT 1 FROM sms_consent WHERE handle=? AND opted_out=1")
      .get(chatIdFromKey(sessionKey))
  )
    throw new Error("Text messaging is off for this conversation.");
  return { ...prefs, createdAt: session.created_at };
}

function history(
  chat: ChatDb,
  db: Database,
  key: string,
  book: ContactBook,
  from: number,
  now: number,
  inboundOnly = false,
) {
  const lines: Line[] = [];
  if (isSmsSession(key)) {
    const handle = chatIdFromKey(key);
    const rows = db
      .query<{ id: number; at: number; text: string; direction: string }, [string, number, number]>(
        "SELECT id,at_ms at,body text,direction FROM sms_messages WHERE conversation=? AND at_ms BETWEEN ? AND ? ORDER BY at_ms",
      )
      .all(handle, from, now);
    for (const row of rows)
      if (row.text?.trim() && (!inboundOnly || row.direction === "in"))
        lines.push({
          id: row.id,
          text: row.text.trim(),
          at: row.at,
          fromMe: row.direction === "out",
        });
    return { guids: [`sms:${handle}`], lines };
  }
  const guids = chatGuidsForSession(key, chat, book);
  if (!guids.length) return { guids, lines };
  const excluded = new Set(
    db
      .query<{ row_id: number }, [string, number]>(
        "SELECT row_id FROM message_routing WHERE session_key<>? AND at_ms>=?",
      )
      .all(key, from)
      .map((r) => r.row_id),
  );
  const read = chat.db.query<
    { id: number; stamp: number; own: number; text: string | null; body: Uint8Array | null },
    [string, number, number]
  >(
    `SELECT m.rowid id,m.date stamp,m.is_from_me own,m.text,m.attributedBody body
     FROM chat c JOIN chat_message_join j ON j.chat_id=c.rowid JOIN message m ON m.rowid=j.message_id
     WHERE c.style=${isGroupSession(key) ? 43 : 45} AND c.guid IN (SELECT value FROM json_each(?)) AND m.date BETWEEN ? AND ?
     ${inboundOnly ? "AND m.is_from_me=0" : ""}
     AND m.item_type=0 AND coalesce(m.associated_message_type,0)=0 AND coalesce(m.date_retracted,0)=0
     ORDER BY m.date`,
  );
  const seen = new Set<number>();
  for (const m of read.iterate(
    JSON.stringify(guids),
    (from - ChatDb.APPLE_EPOCH_MS) * 1e6,
    (now - ChatDb.APPLE_EPOCH_MS) * 1e6,
  )) {
    if (excluded.has(m.id) || seen.has(m.id)) continue;
    seen.add(m.id);
    const text = decodeMessageText(m.text, m.body).replaceAll("\uFFFC", "").trim();
    if (text) lines.push({ id: m.id, at: ChatDb.appleNsToUnixMs(m.stamp), fromMe: !!m.own, text });
  }
  return { guids, lines };
}

// A busy room that never speaks to Edmund is not a Wrapped audience.
function counted(lines: Line[], key: string, config: Config) {
  return isGroupSession(key)
    ? lines.filter((m) => !m.fromMe && isAssistantMentioned(m.text, config.identity.names))
    : lines;
}

type Candidate = ReturnType<typeof assess>["stats"] & {
  key: string;
  proactive: boolean;
  snoozeUntilMs: number | null;
};

export function roster(config: Config, chat: ChatDb, book: ContactBook, now: number, year: number) {
  const cfg = config.announcements;
  const start = homeWallClockMs(year, 1, 1);
  const until = Math.min(now, homeWallClockMs(year + 1, 1, 1) - 1);
  const from = Math.min(start, now - (cfg.window_days + cfg.min_tenure_days + 1) * DAY);
  return inDatabase(join(config.paths.data_dir, "db", "state.db"), (db) => {
    const sessions = db
      .query<{ session_key: string }, [number]>(
        "SELECT session_key FROM sessions WHERE last_inbound_ms>=? ORDER BY last_inbound_ms DESC",
      )
      .all(start);
    const people = new Map<string, Candidate>();
    const rank = (p: Candidate) => (p.insufficient ? 2 : p.otherReason ? 1 : 0);
    for (const { session_key: key } of sessions) {
      if (!isDmSession(key) && !isGroupSession(key) && !key.startsWith("sms:dm:")) continue;
      try {
        if (target(config, key, book) !== key) continue;
        const { proactive, createdAt, snoozeUntilMs } = eligibleSession(db, key, now);
        const { lines } = history(chat, db, key, book, from, now, true);
        const { stats } = assess(counted(lines, key, config), start, until, cfg, now, createdAt);
        if (!stats.yearDays) continue;
        const canon = isGroupSession(key) ? key : book.canon(chatIdFromKey(key));
        const candidate = {
          key,
          ...stats,
          snoozeUntilMs,
          proactive: proactive && config.brown_nose.enabled,
        };
        const previous = people.get(canon);
        if (!previous || rank(candidate) < rank(previous)) people.set(canon, candidate);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "Error") throw error;
      }
    }
    return [...people.values()].sort((a, b) => rank(a) - rank(b) || b.yearDays - a.yearDays);
  });
}

export function collect(
  config: Config,
  raw: string,
  year: number,
  now = Date.now(),
  withContext = true,
  includeOther = false,
  through = now,
): Year {
  const book = new ContactBook(config.contacts, new AddressBook());
  const sessionKey = target(config, raw, book);
  const start = homeWallClockMs(year, 1, 1);
  if (!Number.isInteger(year) || year < 2001 || start > now)
    throw new Error("Choose an existing year.");
  const until = Math.min(now, homeWallClockMs(year + 1, 1, 1) - 1);
  if (through < start || through > now) throw Error("Invalid saved year cutoff.");
  const cutoff = Math.min(until, through);
  const cfg = config.announcements;
  const from = Math.min(start, now - (cfg.window_days + cfg.min_tenure_days + 1) * DAY);
  const { guids, lines, audience, createdAt } = inDatabase(
    join(config.paths.data_dir, "db", "state.db"),
    (db) => {
      const { createdAt } = eligibleSession(db, sessionKey, now);
      const chat = new ChatDb(config.paths.chat_db);
      try {
        return {
          ...history(chat, db, sessionKey, book, from, now),
          createdAt,
          audience: editionAudience(config.paths.data_dir, sessionKey, chat, "draft"),
        };
      } finally {
        chat.close();
      }
    },
  );
  const included = counted(lines, sessionKey, config);
  const { within, stats } = assess(included, start, cutoff, cfg, now, createdAt);
  if (stats.insufficient) throw new Error(stats.insufficient);
  if (stats.otherReason && !includeOther)
    throw new Error(
      "Insufficient activity for a recommendation. Select this chat under More chats.",
    );
  return {
    sessionKey,
    year,
    until: cutoff,
    firstName: isGroupSession(sessionKey)
      ? undefined
      : book.displayName(chatIdFromKey(sessionKey))?.trim().split(/\s+/)[0],
    lines: within,
    recentDays: stats.recent,
    audience,
    ...(withContext
      ? context(config, guids, sessionKey, start, cutoff)
      : { notes: "", projects: [] }),
  };
}

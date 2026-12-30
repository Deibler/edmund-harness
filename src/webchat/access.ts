import type { Database } from "bun:sqlite";
import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { openDb } from "../db/open.ts";
import { webChatDbPath } from "./store.ts";

/**
 * Who may open a conversation on the website.
 *
 * Two credentials, neither of them the portal's standing link (which is a
 * permanent secret in an address, fine for settings and not for a whole
 * conversation):
 *
 *   an invitation   made as a text goes to the person's own chat, so it
 *                   reaches only whoever holds that phone number or address.
 *                   Works once, for a day unless config says less. It is a long secret in a
 *                   link's fragment, which browsers never send to a server, or
 *                   the same invitation as a short code to type on a computer
 *                   that has no Messages.
 *   a device        what an invitation is exchanged for: a random secret in a
 *                   cookie no script can read, tied to one conversation, which
 *                   ends after days unused or when anyone signs it out.
 *
 * And one for a group, which opens no conversation: a key to the page of what
 * he is doing for it. Everybody in the group has the same text, so it opens
 * any number of times and for a week. It is in a link's fragment too, and the
 * page sends it with each thing it asks. No route takes it but the few that
 * page reads from (dashboard/server/chat/group-routes.ts).
 *
 * Only keyed hashes are stored: a copy of the database opens nothing.
 */

/** No vowels, so no words; no 0, 1, I, L or O, so nothing to misread. */
const CODE_ALPHABET = "23456789BCDFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 9;

export type Invitation = { ticket: string; code: string; expiresMs: number };

/** Either half of an invitation: the link's secret, or the code as it was typed. */
export type InvitationProof = { ticket: string } | { code: string };

export type Device = {
  id: string;
  sessionKey: string;
  label: string;
  madeMs: number;
  seenMs: number;
};

type DeviceRow = {
  id: string;
  session_key: string;
  label: string;
  made_ms: number;
  seen_ms: number;
};

const toDevice = (r: DeviceRow): Device => ({
  id: r.id,
  sessionKey: r.session_key,
  label: r.label,
  madeMs: r.made_ms,
  seenMs: r.seen_ms,
});

/** What was typed, as it was issued: case, spaces and dashes do not matter. */
export function normalizeCode(typed: string): string {
  return typed.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

function newCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** `XXX-XXX-XXX`, as it is shown. */
function spelled(code: string): string {
  return code.match(/.{3}/g)!.join("-");
}

/** How long an unused invitation works, as it is said to people. */
export function invitationLasts(minutes: number): string {
  if (minutes === 1_440) return "a day";
  if (minutes === 60) return "an hour";
  return minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;
}

export type AccessLimits = {
  linkMinutes: number;
  /** A device not used for this long is signed out. */
  idleDays: number;
  /** A device is signed out this long after it signed in, used or not. */
  maxDays: number;
};

/** The store with the limits config.toml sets. */
export function accessFor(
  w: { link_minutes: number; idle_days: number; max_days: number },
  dataDir: string,
  secret: Buffer,
): AccessStore {
  const limits = { linkMinutes: w.link_minutes, idleDays: w.idle_days, maxDays: w.max_days };
  return new AccessStore(dataDir, secret, limits);
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS invitations (
    ticket_hash TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    session_key TEXT NOT NULL,
    made_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    session_key TEXT NOT NULL,
    label TEXT NOT NULL,
    made_ms INTEGER NOT NULL,
    seen_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS devices_session_idx ON devices(session_key);
  CREATE TABLE IF NOT EXISTS group_keys (
    key_hash TEXT PRIMARY KEY,
    session_key TEXT NOT NULL,
    expires_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS welcomed (
    session_key TEXT PRIMARY KEY,
    at_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sign_in_notices (
    id TEXT PRIMARY KEY,
    session_key TEXT NOT NULL,
    label TEXT NOT NULL,
    at_ms INTEGER NOT NULL
  );
`;

/**
 * Close the website to everybody at once: every browser signed out and every
 * invitation and group's key void, whoever's they are. Returns how many browsers, or null when
 * this machine has no website to close. The notices still owed stay owed.
 */
export function signEverybodyOut(dataDir: string): number | null {
  if (!existsSync(webChatDbPath(dataDir))) return null;
  const db = openDb(webChatDbPath(dataDir));
  try {
    db.exec(SCHEMA);
    return db.transaction(() => {
      db.query("DELETE FROM invitations").run();
      db.query("DELETE FROM group_keys").run();
      return Number(db.query("DELETE FROM devices").run().changes);
    })();
  } finally {
    db.close();
  }
}

/** A sign-in the person has not been told of yet. */
export type OwedNotice = { id: string; sessionKey: string; label: string; atMs: number };

const DAY_MS = 86_400_000;
/** `seen_ms` is written at most this often: it is read by days. */
const SEEN_EVERY_MS = 60_000;
/** Invitations a conversation may have open at once; a new one ends the oldest. Every
 *  text with a link to the site has one, so it is more than a busy day of them. */
const OPEN_INVITATIONS = 12;
/** How long the link to a group's page opens it. Who has left the group still has the
 *  text, and Messages does not reliably say that they left, so it ends by itself. */
export const GROUP_LINK_DAYS = 7;

export class AccessStore {
  private readonly db: Database;

  constructor(
    dataDir: string,
    private readonly secret: Buffer,
    private readonly limits: AccessLimits,
    private readonly now: () => number = Date.now,
  ) {
    this.db = openDb(webChatDbPath(dataDir));
    this.db.exec(SCHEMA);
  }

  private hash(kind: "ticket" | "code" | "device" | "group", value: string): string {
    return createHmac("sha256", this.secret).update(`webchat:${kind}:${value}`).digest("hex");
  }

  // --- invitations ---

  invite(sessionKey: string): Invitation {
    const now = this.now();
    const ticket = randomBytes(32).toString("base64url");
    const code = newCode();
    const expiresMs = now + this.limits.linkMinutes * 60_000;
    this.db.transaction(() => {
      this.db.query("DELETE FROM invitations WHERE expires_ms <= ?").run(now);
      this.db
        .query(
          `DELETE FROM invitations WHERE session_key = ? AND ticket_hash NOT IN (
             SELECT ticket_hash FROM invitations WHERE session_key = ?
             ORDER BY made_ms DESC LIMIT ?)`,
        )
        .run(sessionKey, sessionKey, OPEN_INVITATIONS - 1);
      this.db
        .query(
          "INSERT INTO invitations (ticket_hash, code_hash, session_key, made_ms, expires_ms) VALUES (?, ?, ?, ?, ?)",
        )
        .run(this.hash("ticket", ticket), this.hash("code", code), sessionKey, now, expiresMs);
    })();
    return { ticket, code: spelled(code), expiresMs };
  }

  /** The conversation an invitation would open, or null. It stays unused. */
  whose(by: InvitationProof): string | null {
    const { column, hash } = this.stored(by);
    return this.stillOpen(
      this.db
        .query(`SELECT session_key, expires_ms FROM invitations WHERE ${column} = ?`)
        .get(hash),
    );
  }

  /**
   * Use an invitation up: the conversation it opens, or null. The delete is
   * the check, so two browsers racing on one link cannot both win.
   */
  redeem(by: InvitationProof): string | null {
    const { column, hash } = this.stored(by);
    return this.stillOpen(
      this.db
        .query(`DELETE FROM invitations WHERE ${column} = ? RETURNING session_key, expires_ms`)
        .get(hash),
    );
  }

  private stored(by: InvitationProof): { column: string; hash: string } {
    return "ticket" in by
      ? { column: "ticket_hash", hash: this.hash("ticket", by.ticket) }
      : { column: "code_hash", hash: this.hash("code", normalizeCode(by.code)) };
  }

  private stillOpen(row: unknown): string | null {
    const found = row as { session_key: string; expires_ms: number } | null;
    return found && found.expires_ms > this.now() ? found.session_key : null;
  }

  // --- devices ---

  /** Sign a browser in. The secret goes into its cookie and is not kept here. */
  addDevice(sessionKey: string, label: string): { device: Device; token: string } {
    const now = this.now();
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    this.db
      .query(
        "INSERT INTO devices (id, token_hash, session_key, label, made_ms, seen_ms) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, this.hash("device", token), sessionKey, label, now, now);
    return { device: { id, sessionKey, label, madeMs: now, seenMs: now }, token };
  }

  /** The device a cookie belongs to, or null when it is unknown, idle or old. */
  deviceFor(token: string): Device | null {
    const now = this.now();
    const row = this.db
      .query("SELECT * FROM devices WHERE token_hash = ?")
      .get(this.hash("device", token)) as DeviceRow | null;
    if (!row) return null;
    if (this.expired(row, now)) {
      this.db.query("DELETE FROM devices WHERE id = ?").run(row.id);
      return null;
    }
    if (now - row.seen_ms >= SEEN_EVERY_MS) {
      this.db.query("UPDATE devices SET seen_ms = ? WHERE id = ?").run(now, row.id);
    }
    return toDevice(row);
  }

  private expired(row: DeviceRow, now: number): boolean {
    return (
      now - row.seen_ms > this.limits.idleDays * DAY_MS ||
      now - row.made_ms > this.limits.maxDays * DAY_MS
    );
  }

  /** Whether a device is still signed in, without counting as a use of it. */
  isSignedIn(id: string): boolean {
    const row = this.db.query("SELECT * FROM devices WHERE id = ?").get(id) as DeviceRow | null;
    return row !== null && !this.expired(row, this.now());
  }

  devices(sessionKey: string): Device[] {
    const now = this.now();
    const rows = this.db
      .query("SELECT * FROM devices WHERE session_key = ? ORDER BY seen_ms DESC")
      .all(sessionKey) as DeviceRow[];
    return rows.filter((r) => !this.expired(r, now)).map(toDevice);
  }

  // --- a group's page ---

  /** A key to the page of what he is doing for a group, for a text on its way there. */
  groupKey(sessionKey: string): string {
    const now = this.now();
    const key = randomBytes(32).toString("base64url");
    this.db.query("DELETE FROM group_keys WHERE expires_ms <= ?").run(now);
    this.db
      .query("INSERT INTO group_keys (key_hash, session_key, expires_ms) VALUES (?, ?, ?)")
      .run(this.hash("group", key), sessionKey, now + GROUP_LINK_DAYS * DAY_MS);
    return key;
  }

  /** The group whose page a key opens, or null. */
  groupOf(key: string): string | null {
    return this.stillOpen(
      this.db
        .query("SELECT session_key, expires_ms FROM group_keys WHERE key_hash = ?")
        .get(this.hash("group", key)),
    );
  }

  // --- signing out ---

  /** Sign out one device of a conversation, or every one of them, and then void its links too. */
  signOut(sessionKey: string, id?: string): number {
    const { changes } = id
      ? this.db.query("DELETE FROM devices WHERE session_key = ? AND id = ?").run(sessionKey, id)
      : this.db.query("DELETE FROM devices WHERE session_key = ?").run(sessionKey);
    if (!id) {
      this.db.query("DELETE FROM invitations WHERE session_key = ?").run(sessionKey);
      this.db.query("DELETE FROM group_keys WHERE session_key = ?").run(sessionKey);
    }
    return Number(changes);
  }

  // --- telling the person ---

  /**
   * Note that the person is to be told of a sign-in. It is kept apart from the
   * device and outlives it: whoever signs in while the daemon is down could
   * otherwise sign out again and nobody would hear of it.
   */
  oweNotice(sessionKey: string, label: string): void {
    this.db
      .query("INSERT INTO sign_in_notices (id, session_key, label, at_ms) VALUES (?, ?, ?, ?)")
      .run(randomUUID(), sessionKey, label, this.now());
  }

  /** The notices not sent yet, oldest first. */
  owedNotices(): OwedNotice[] {
    return this.db
      .query(
        "SELECT id, session_key AS sessionKey, label, at_ms AS atMs FROM sign_in_notices ORDER BY at_ms",
      )
      .all() as OwedNotice[];
  }

  settleNotice(id: string): void {
    this.db.query("DELETE FROM sign_in_notices WHERE id = ?").run(id);
  }

  /** Forget what a person was still to be told: for erasing them. */
  forgetNotices(sessionKey: string): void {
    this.db.query("DELETE FROM sign_in_notices WHERE session_key = ?").run(sessionKey);
  }

  // --- the first visit ---

  /** Whether the person has been shown around, on any browser. */
  isWelcomed(sessionKey: string): boolean {
    return this.db.query("SELECT 1 FROM welcomed WHERE session_key = ?").get(sessionKey) !== null;
  }

  setWelcomed(sessionKey: string): void {
    this.db
      .query("INSERT OR IGNORE INTO welcomed (session_key, at_ms) VALUES (?, ?)")
      .run(sessionKey, this.now());
  }

  close(): void {
    this.db.close();
  }
}

/**
 * A made-up machine for the website: a Messages database with people, groups
 * and texts in it, and the stores beside it. The site's tests and the demo
 * (`scripts/webchat-demo.ts`) are built from it, so neither reads a real
 * conversation. Everyone in it is invented.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatDeps } from "../../dashboard/server/chat/deps.ts";
import { AgentStore } from "../../src/agents/store.ts";
import { BgJobStore } from "../../src/background/store.ts";
import { ConfigSchema } from "../../src/config/config.ts";
import { CronStore } from "../../src/cron/store.ts";
import { ChatDb } from "../../src/imessage/db.ts";
import { ContactBook } from "../../src/sessions/contacts.ts";
import { groupKeyFor } from "../../src/sessions/key.ts";
import { TopicStore } from "../../src/topics/store.ts";
import { AccessStore } from "../../src/webchat/access.ts";
import { groupRefusal, websiteRefusal } from "../../src/webchat/admission.ts";
import type { DoorClient } from "../../src/webchat/door.ts";
import { WebChatStore, webChatDbPath } from "../../src/webchat/store.ts";

export const PEOPLE = {
  operator: { name: "Robin", handle: "+15550100001" },
  friend: { name: "Sam", handle: "+15550100002" },
  stranger: { name: "Alex", handle: "+15550100003" },
} as const;

/** A group he answers in, which a test makes with `world.group()`. */
export const GROUP = { guid: "any;+;chat5550100", name: "Cabin weekend" };
export const GROUP_KEY = groupKeyFor(GROUP.guid);

export const keyOf = (handle: string) => `imessage:dm:${handle}`;
export const dmOf = (handle: string) => `any;-;${handle}`;

const SCHEMA = `
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
  CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, style INTEGER, chat_identifier TEXT,
    display_name TEXT, service_name TEXT);
  CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
  CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT UNIQUE, text TEXT, handle_id INTEGER,
    is_from_me INTEGER, date INTEGER, attributedBody BLOB, associated_message_guid TEXT,
    associated_message_type INTEGER, associated_message_emoji TEXT, item_type INTEGER DEFAULT 0,
    group_action_type INTEGER DEFAULT 0, other_handle INTEGER DEFAULT 0, error INTEGER DEFAULT 0,
    thread_originator_guid TEXT, cache_has_attachments INTEGER DEFAULT 0);
  CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
  CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename TEXT, mime_type TEXT,
    total_bytes INTEGER, transfer_name TEXT);
  CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
`;

type NewText = {
  /** Null when Edmund sent it. */
  from: string | null;
  text: string | null;
  atMs: number;
  replyTo?: string;
  files?: Array<{ name: string; content: string | Uint8Array }>;
  over?: Record<string, string | number | null>;
};

type DoorCalls = Pick<DoorClient, "submit" | "stop" | "signedIn" | "live">;

export class ChatWorld {
  /** Real path: files are checked against it after links are followed. */
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), "edmund-chat-world-")));
  readonly dataDir = join(this.dir, "data");
  readonly messages: Database;
  readonly deps: ChatDeps;
  private readonly sandboxBefore = process.env.EDMUND_SANDBOX_ROOT;
  private texts = 0;

  constructor(door: DoorCalls, opts: { origin?: string; now?: () => number } = {}) {
    mkdirSync(join(this.dir, "Attachments"), { recursive: true });
    mkdirSync(join(this.dataDir, "db"), { recursive: true });
    process.env.EDMUND_SANDBOX_ROOT = join(this.dir, "sandbox");
    const path = join(this.dir, "chat.db");
    this.messages = new Database(path);
    this.messages.exec("PRAGMA journal_mode = WAL");
    this.messages.exec(SCHEMA);
    const { operator, friend } = PEOPLE;
    const origin = opts.origin ?? "https://chat.example.com";
    const config = ConfigSchema.parse({
      self: { handles: ["bot@example.com"] },
      allowlist: { dm: [operator.handle, friend.handle], groups: [GROUP.guid] },
      identity: {},
      security: { operator_handles: [operator.handle] },
      contacts: Object.values(PEOPLE).map((p) => ({ name: p.name, handles: [p.handle] })),
      paths: { data_dir: this.dataDir, chat_db: path },
      webchat: { enabled: true, origin, groups: true },
    });
    const secret = Buffer.alloc(32, 7);
    const { link_minutes, idle_days, max_days } = config.webchat;
    const limits = { linkMinutes: link_minutes, idleDays: idle_days, maxDays: max_days };
    // A page of its own: whether the site has been built must not decide a test.
    const distDir = join(this.dir, "dist");
    mkdirSync(distDir);
    writeFileSync(join(distDir, "chat.html"), "<!doctype html><title>Edmund</title>");
    this.deps = {
      config,
      refuses: (key) => websiteRefusal(config, key),
      refusesGroup: (key) => groupRefusal(config, key),
      dataDir: this.dataDir,
      origin,
      secret,
      chatDb: new ChatDb(path),
      contacts: new ContactBook(config.contacts),
      crons: new CronStore(this.dataDir),
      agents: new AgentStore(this.dataDir),
      bgJobs: new BgJobStore(this.dataDir),
      store: new WebChatStore(this.dataDir),
      topics: new TopicStore(this.dataDir),
      access: new AccessStore(this.dataDir, secret, limits, opts.now),
      door: door as DoorClient,
      distDir,
      mediaDir: join(import.meta.dir, "../../dashboard/web/media"),
    };
    for (const { handle } of Object.values(PEOPLE)) this.chat(dmOf(handle), [handle]);
  }

  // --- Messages ---

  private insert(table: string, row: Record<string, unknown>): number {
    const names = Object.keys(row);
    const sql = `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`;
    return Number(
      this.messages.query(sql).run(...(Object.values(row) as string[])).lastInsertRowid,
    );
  }

  private handleId(handle: string): number {
    const found = this.messages.query("SELECT ROWID AS id FROM handle WHERE id = ?").get(handle);
    return (found as { id: number } | null)?.id ?? this.insert("handle", { id: handle });
  }

  private chatId(guid: string): number {
    const row = this.messages.query("SELECT ROWID AS id FROM chat WHERE guid = ?").get(guid);
    return (row as { id: number }).id;
  }

  chat(guid: string, handles: readonly string[], name = ""): string {
    const style = guid.includes(";+;") ? 43 : 45;
    const id = this.insert("chat", { guid, style, display_name: name });
    for (const h of handles) {
      this.insert("chat_handle_join", { chat_id: id, handle_id: this.handleId(h) });
    }
    return guid;
  }

  /** The group, with the operator and their friend in it. Returns its session key. */
  group(): string {
    const { operator, friend } = PEOPLE;
    this.chat(GROUP.guid, [operator.handle, friend.handle], GROUP.name);
    return GROUP_KEY;
  }

  text(chatGuid: string, t: NewText): string {
    const guid = `TEXT-${++this.texts}`;
    const date = (t.atMs - ChatDb.APPLE_EPOCH_MS) * ChatDb.NS_PER_MS;
    const id = this.insert("message", {
      guid,
      text: t.text,
      handle_id: t.from ? this.handleId(t.from) : 0,
      is_from_me: t.from ? 0 : 1,
      date,
      thread_originator_guid: t.replyTo ?? null,
      ...t.over,
    });
    this.insert("chat_message_join", {
      chat_id: this.chatId(chatGuid),
      message_id: id,
      message_date: date,
    });
    for (const f of t.files ?? []) {
      const path = join(this.dir, "Attachments", `${guid}-${f.name}`);
      writeFileSync(path, f.content);
      this.attach(id, path, f.name, Buffer.byteLength(f.content));
    }
    return guid;
  }

  /** Record a file on a message, wherever the path points. */
  attach(messageId: number, path: string, name: string, bytes = 1): number {
    const file = this.insert("attachment", {
      filename: path,
      transfer_name: name,
      total_bytes: bytes,
    });
    this.insert("message_attachment_join", { message_id: messageId, attachment_id: file });
    return file;
  }

  tapback(chatGuid: string, target: string, from: string | null, type: number, atMs: number): void {
    this.text(chatGuid, {
      from,
      text: "Reacted",
      atMs,
      over: { associated_message_guid: `p:0/${target}`, associated_message_type: type },
    });
  }

  unsend(guid: string): void {
    this.messages.query("UPDATE message SET text = '' WHERE guid = ?").run(guid);
  }

  // --- the person's folder and browser ---

  sandboxFile(handle: string, rel: string, content: string | Uint8Array, atMs?: number): string {
    const path = join(this.dir, "sandbox", `dm_${handle.replace(/\D/g, "")}`, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
    if (atMs) utimesSync(path, atMs / 1000, atMs / 1000);
    return path;
  }

  /** Say when a sub-agent ran: its store only knows now. */
  agentTimes(id: string, startedMs: number, endedMs: number): void {
    this.ranAt(
      "agents.db",
      "UPDATE agents SET spawned_at = ?, finished_at = ?",
      [startedMs, endedMs],
      id,
    );
  }

  /** A step in the background that has ended. */
  jobRan(handle: string, id: string, startedMs: number, endedMs: number): void {
    const job = { id, sandboxPath: this.dir, toolName: "generate_image", argsJson: "{}" };
    this.deps.bgJobs.create({ ...job, sessionKey: keyOf(handle) });
    const set = "UPDATE bg_jobs SET status = 'done', started_at = ?, finished_at = ?";
    this.ranAt("bg_jobs.db", set, [startedMs, endedMs], id);
  }

  private ranAt(name: string, set: string, times: [number, number], id: string): void {
    const db = new Database(join(this.dataDir, "db", name));
    db.query(`${set} WHERE id = ?`).run(...times, id);
    db.close();
  }

  /** As if they had never been shown around. */
  newcomer(handle: string): void {
    const db = new Database(webChatDbPath(this.dataDir));
    db.query("DELETE FROM welcomed WHERE session_key = ?").run(keyOf(handle));
    db.close();
  }

  /** A signed-in browser's cookie. */
  signIn(handle: string): { cookie: string; deviceId: string } {
    const { device, token } = this.deps.access.addDevice(keyOf(handle), "Test browser");
    const name = this.deps.origin.startsWith("https:") ? "__Host-chat" : "chat";
    return { cookie: `${name}=${token}`, deviceId: device.id };
  }

  close(): void {
    this.deps.access.close();
    this.deps.topics.close();
    this.deps.store.close();
    this.deps.bgJobs.close();
    this.deps.crons.close();
    this.deps.chatDb.close();
    this.messages.close();
    if (this.sandboxBefore === undefined)
      Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
    else process.env.EDMUND_SANDBOX_ROOT = this.sandboxBefore;
    rmSync(this.dir, { recursive: true, force: true });
  }
}

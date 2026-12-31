import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import { ChatDb } from "../src/imessage/db.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { historyTools } from "../src/mcp/tools/history.ts";
import { artifactReadPath } from "../src/mcp/tools/semantic-recall.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import { dmKeyFor } from "../src/sessions/key.ts";

const OWNER = "+15550100001";
const FRIEND = "+15550100002";
const dataDir = mkdtempSync(join(tmpdir(), "edmund-operator-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));
const config = ConfigSchema.parse({
  paths: { data_dir: dataDir },
  self: { handles: [] },
  allowlist: {},
  identity: {},
  security: { operator_handles: [OWNER], contact_tier: "operator" },
  contacts: [
    { name: "Sam One", handles: [FRIEND, "sam@example.com"] },
    { name: "Sam Two", handles: ["+15550100003"] },
  ],
});
const contacts = new ContactBook(config.contacts);
const ownerKey = dmKeyFor(OWNER);
function find(key = ownerKey, extra: Partial<ToolContext> = {}) {
  return historyTools({
    sessionKey: key,
    config,
    contacts,
    sessionTier: "operator",
    guestTier: null,
    ...extra,
  } as ToolContext).find((t) => t.name === "find_sent_files");
}

test("operator identity comes from the configured DM even when all contacts have operator tools", () => {
  const prompt = (sessionKey: string, guest = false, full = true) =>
    buildRunSystemPrompt(
      {
        sessionKey,
        senderLabel: "Operator",
        senderHandle: OWNER,
        sandboxPath: "/tmp/unused",
        subjectText: "",
        ...(guest
          ? {
              guest: {
                tier: "keyed-guest" as const,
                loadout: "allowlisted" as const,
                campaignContextPath: null,
              },
            }
          : {}),
      },
      {
        ...config,
        security: { ...config.security, model_host_access: full ? "full" : "sandboxed" },
      },
    );
  expect(find()).toBeDefined();
  const p = prompt(ownerKey);
  expect(p).toContain("verified operator's DM");
  expect(p).toContain("Before saying you can't, check");
  expect(p).toContain("Keep any approval they reserved");
  expect(p).toContain("find_sent_files(recipient, keyword)");
  expect(p).toContain("Use the shell to search and verify");
  expect(prompt(ownerKey, false, false)).toContain("This workspace is scoped to this chat");
  expect(p).not.toContain("The people who text you are the operator's family");
  for (const key of [
    dmKeyFor(FRIEND),
    "imessage:group:friends",
    `sms:dm:${OWNER}`,
    "mirror:room",
    "agent:job",
  ]) {
    expect(find(key)).toBeUndefined();
    expect(prompt(key)).not.toContain("find_sent_files");
    expect(prompt(key)).not.toContain("Use the shell to search and verify");
  }
  expect(prompt(ownerKey, true)).not.toContain("verified operator's DM");
  expect(find(ownerKey, { guestTier: "keyed-guest" })).toBeUndefined();
  expect(find(ownerKey, { sessionTier: "contact" })).toBeUndefined();
});

test("an indexed project path opens from the chat cwd without exposing extra paths to other sessions", () => {
  const root = mkdtempSync(join(tmpdir(), "edmund-recall-"));
  try {
    const sandboxPath = join(root, "dm_owner");
    const file = join(root, "dm_friend", "card", "draft.py");
    mkdirSync(sandboxPath);
    mkdirSync(join(root, "dm_friend", "card"), { recursive: true });
    writeFileSync(file, "draft");
    const ctx = {
      config: { ...config, security: { ...config.security, model_host_access: "full" } },
      sessionKey: ownerKey,
      sessionTier: "operator",
      guestTier: null,
      sandboxPath,
    } as ToolContext;
    const ref = "artifact:sandbox/dm_friend/card/draft.py#3";
    expect(artifactReadPath(ctx, ref, "artifacts")).toBe(file);
    expect(artifactReadPath(ctx, ref, "global")).toBeUndefined();
    expect(artifactReadPath({ ...ctx, config }, ref, "artifacts")).toBeUndefined();
    const friend = { ...ctx, sessionKey: dmKeyFor(FRIEND) };
    expect(artifactReadPath(friend, ref, "artifacts")).toBeUndefined();
    expect(
      artifactReadPath({ ...friend, sandboxPath: join(root, "dm_friend") }, ref, "this-chat"),
    ).toBe(file);
    expect(
      artifactReadPath(ctx, "artifact:sandbox/dm_owner/../dm_friend/card/draft.py#1", "artifacts"),
    ).toBeUndefined();
    expect(
      artifactReadPath(ctx, "artifact:sandbox/dm_friend/card/missing.py#0", "artifacts"),
    ).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("looking up a previous deliverable", () => {
  let dir: string;
  let chatDb: ChatDb;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "edmund-project-"));
    const path = join(dir, "chat.db");
    const db = new Database(path);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE chat (guid TEXT, style INTEGER);
      CREATE TABLE handle (id TEXT);
      CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
      CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
      CREATE TABLE message (guid TEXT, date INTEGER, is_from_me INTEGER, handle_id INTEGER, is_sent INTEGER, error INTEGER);
      CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
      CREATE TABLE attachment (filename TEXT, mime_type TEXT);
      INSERT INTO chat VALUES ('alias',45), ('group',43), ('other',45), ('current',45);
      INSERT INTO handle VALUES ('e:sam@example.com'), ('+15550100003'), ('${OWNER}');
      INSERT INTO chat_handle_join VALUES (1,1), (2,1), (3,2), (4,3);
    `);
    function add(chat: number, file: string, me = 1, sent = 1, error = 0) {
      const id = db
        .query("INSERT INTO message VALUES ('private-guid', 12345678, ?, 1, ?, ?)")
        .run(me, sent, error).lastInsertRowid;
      db.query("INSERT INTO chat_message_join VALUES (?, ?)").run(chat, id);
      db.query("INSERT INTO attachment VALUES (?, 'image/png')").run(join(dir, file));
      db.query("INSERT INTO message_attachment_join VALUES (?,?)").run(id, id);
      if (!file.startsWith("missing")) writeFileSync(join(dir, file), "image");
    }
    add(1, "Poster_final.png");
    add(1, "poster_upload.png", 0);
    add(1, "poster_draft.png", 1, 0);
    add(1, "poster_failed.png", 1, 1, 1);
    add(1, "another.png");
    add(1, "missing_poster.png");
    add(2, "poster_group.png");
    add(3, "poster_other.png");
    add(4, "poster_current.png", 0);
    db.close();
    chatDb = new ChatDb(path);
  });
  afterEach(() => {
    chatDb.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function lookup(recipient: string, keyword: string) {
    const tool = find(ownerKey, { chatDb })!;
    const res = await tool.handler(tool.inputSchema.parse({ recipient, keyword }));
    return JSON.stringify(res);
  }
  test("uses name or exact handle and returns only matching sent files across aliases", async () => {
    for (const recipient of ["Sam One", FRIEND, "sam@example.com"]) {
      const result = await lookup(recipient, "poster");
      expect(result).toContain(join(dir, "Poster_final.png"));
      expect(result.match(/\.png/g)).toHaveLength(1);
      expect(result).not.toContain("private-guid");
    }
    const list = historyTools({
      config,
      contacts,
      chatDb,
      sessionKey: ownerKey,
      sessionTier: "operator",
      chatGuids: ["current"],
      sandboxPath: dir,
    } as ToolContext).find((t) => t.name === "list_attachments")!;
    const local = JSON.stringify(await list.handler(list.inputSchema.parse({})));
    expect(local).toContain("poster_current.png");
    expect(local).not.toContain("Poster_final.png");
  });
  test("no guessing between people, wildcard listing or claiming a missing file is available", async () => {
    for (const recipient of ["Sam", "Unknown"])
      expect(await lookup(recipient, "poster")).toContain("No unique recipient");
    expect(await lookup(FRIEND, "post%")).toContain("No sent filename matched");
    expect(await lookup(FRIEND, "missing")).toContain("no longer on disk");
    expect(find()!.inputSchema.safeParse({ recipient: FRIEND, keyword: "%%" }).success).toBe(false);
  });
});

/**
 * One conversation in two places: every reader of a chat's history sees what
 * was said on the website in with its texts, in the order it was said.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import { ChatDb } from "../src/imessage/db.ts";
import { countBefore, getMessagesBefore, getRecentMessages } from "../src/imessage/history.ts";
import { getMessage, searchMessages } from "../src/imessage/search.ts";
import { requestReader } from "../src/mcp/computer-use/request.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { historyTools } from "../src/mcp/tools/history.ts";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { Indexer } from "../src/memory/indexer.ts";
import { VectorStore } from "../src/memory/vector-store.ts";
import { ContactBook } from "../src/sessions/contacts.ts";
import { WebChatStore } from "../src/webchat/store.ts";
import { sideTranscriptOf } from "../src/webchat/transcript.ts";
import { emptyChatDb } from "./helpers/chat-db.ts";
import { ChatWorld } from "./helpers/chat-world.ts";

const HANDLE = "+15550100001";
const KEY = `imessage:dm:${HANDLE}`;
const GUID = `any;-;${HANDLE}`;
const START = Date.now() - 3_600_000;

let dataDir: string;
let chat: { path: string; cleanup: () => void };
let chatDb: ChatDb;
let web: WebChatStore;

/** Texts at minutes 0, 2, 4; website messages at 1, 3, 5. */
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "webchat-history-"));
  chat = emptyChatDb();
  const db = new Database(chat.path);
  db.exec("ALTER TABLE attachment ADD COLUMN user_info BLOB");
  db.exec(`INSERT INTO chat VALUES (1, '${GUID}', '${HANDLE}', NULL, 'iMessage')`);
  db.exec(`INSERT INTO handle VALUES (1, '${HANDLE}', 'iMessage')`);
  for (const [row, minute] of [
    [10, 0],
    [11, 2],
    [12, 4],
  ] as const) {
    const ns = (START + minute * 60_000 - 978_307_200_000) * 1e6;
    db.query(
      "INSERT INTO message (ROWID, guid, text, handle_id, is_from_me, date, associated_message_type) VALUES (?, ?, ?, 1, 0, ?, 0)",
    ).run(row, `im-${row}`, `text at ${minute}`, ns);
    db.query("INSERT INTO chat_message_join VALUES (1, ?)").run(row);
  }
  db.close();
  chatDb = new ChatDb(chat.path);
  web = new WebChatStore(dataDir);
  for (const minute of [1, 3, 5]) {
    web.say({
      sessionKey: KEY,
      // Another spelling of the same chat: chat.db holds both.
      chatGuid: `iMessage;-;${HANDLE}`,
      body: `site at ${minute}`,
      atMs: START + minute * 60_000,
    });
  }
  chatDb.side = sideTranscriptOf(web);
});
afterEach(() => {
  chatDb.close();
  web.close();
  chat.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

const at = (minute: number) => START + minute * 60_000;
const words = (lines: { text: string }[]) => lines.map((l) => l.text);

describe("reading back", () => {
  test("interleaves both, in order, keeping the latest", () => {
    expect(words(getRecentMessages(chatDb, GUID, Number.MAX_SAFE_INTEGER, 10))).toEqual([
      "text at 0",
      "site at 1",
      "text at 2",
      "site at 3",
      "text at 4",
      "site at 5",
    ]);
    expect(words(getRecentMessages(chatDb, GUID, Number.MAX_SAFE_INTEGER, 3))).toEqual([
      "site at 3",
      "text at 4",
      "site at 5",
    ]);
  });

  test("stops at the anchor on both sides, by row or by time", () => {
    const before = ["text at 0", "site at 1", "text at 2", "site at 3"];
    expect(words(getRecentMessages(chatDb, GUID, 12, 10))).toEqual(before);
    expect(words(getMessagesBefore(chatDb, GUID, at(4), 10))).toEqual(before);
    expect(countBefore(chatDb, GUID, at(4))).toBe(4);
  });

  test("another person's chat gets none of it", () => {
    const other = "any;-;+15550100002";
    expect(getRecentMessages(chatDb, other, Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
    expect(countBefore(chatDb, other, at(10))).toBe(0);
  });

  test("with no website there is nothing to merge", () => {
    chatDb.side = null;
    expect(words(getMessagesBefore(chatDb, GUID, at(10), 10))).toEqual([
      "text at 0",
      "text at 2",
      "text at 4",
    ]);
  });
});

describe("finding", () => {
  test("a search covers both, newest first, within its limits", () => {
    const find = (over: object) =>
      searchMessages(chatDb, { chatGuids: [GUID], query: " at ", limit: 10, ...over }).hits;
    expect(words(find({}))[0]).toBe("site at 5");
    expect(find({})).toHaveLength(6);
    expect(words(find({ limit: 2 }))).toEqual(["site at 5", "text at 4"]);
    expect(words(find({ query: "SITE", sinceMs: at(2) }))).toEqual(["site at 5", "site at 3"]);
    // These were the assistant's; a search for the person's words leaves them out.
    expect(find({ query: "site", senderHandle: HANDLE })).toEqual([]);
  });

  test("a message found can be opened by the guid the search gave", () => {
    const [hit] = searchMessages(chatDb, { chatGuids: [GUID], query: "site at 3", limit: 1 }).hits;
    expect(getMessage(chatDb, hit!.msgGuid)).toMatchObject({ text: "site at 3", fromMe: true });
  });
});

test("the model's own scroll-back tool pages through both without a gap or a repeat", async () => {
  const ctx = {
    config: ConfigSchema.parse({
      self: { handles: [] },
      allowlist: {},
      identity: {},
      outbound: { mode: "*" },
    }),
    chatDb,
    contacts: new ContactBook([]),
    sessionKey: KEY,
    chatGuids: [GUID],
    dataDir,
    guestTier: null,
    sessionTier: "operator",
  } as unknown as ToolContext;
  const tool = historyTools(ctx).find((t) => t.name === "get_thread_context")!;
  const seen: string[] = [];
  let before: number | undefined;
  for (let page = 0; page < 3; page++) {
    const out = (await tool.handler({ limit: 2, before_time: before })).content[0] as {
      text: string;
    };
    const lines = out.text.match(/(?:text|site) at \d/g)!;
    seen.unshift(...lines);
    const next = /\((\d+) earlier messages? exist; call again with before_time=(\S+)/.exec(
      out.text,
    );
    expect(Number(next?.[1] ?? 0)).toBe(4 - page * 2);
    before = next ? Date.parse(next[2]!) : undefined;
  }
  expect(seen).toEqual([
    "text at 0",
    "site at 1",
    "text at 2",
    "site at 3",
    "text at 4",
    "site at 5",
  ]);
});

test("what was said on the website can be recalled, once, and says where", async () => {
  const vectors = new VectorStore(join(dataDir, "vector.db"));
  const indexer = new Indexer(chatDb, vectors, new HashEmbedProvider(), {
    maxChars: 500,
    minChars: 3,
    batchSize: 8,
    chunkSize: 100,
    backfillDays: 0,
    sandboxRoot: join(dataDir, "sandbox"),
  });
  indexer.attachTranscript({
    name: "web",
    said: "on the website",
    rowsAfter: (afterId, limit) => web.rowsAfter(afterId, limit),
  });
  expect((await indexer.tick()).messages).toBe(6);
  expect((await indexer.tick()).messages).toBe(0);
  const db = new Database(join(dataDir, "vector.db"), { readonly: true });
  const rows = db.query("SELECT text FROM rows WHERE text LIKE '%site at%'").all() as {
    text: string;
  }[];
  db.close();
  vectors.close();
  expect(rows).toHaveLength(3);
  expect(rows[0]!.text).toContain("me (on the website): site at");
});

test("what was asked for on the website is what the screen guard weighs", () => {
  const world = new ChatWorld({} as never);
  try {
    const { config, store } = world.deps;
    world.text(GUID, { from: HANDLE, text: "Good morning", atMs: START });
    store.receive({
      sessionKey: KEY,
      chatGuid: GUID,
      fromHandle: HANDLE,
      body: "Open the calendar on your screen",
      files: [],
      clientId: "asked-on-the-site",
      rowId: -1,
      atMs: START + 1_000,
    });
    expect(requestReader(config, KEY)()).toEqual([
      "Robin: Good morning",
      "Robin: Open the calendar on your screen",
    ]);
  } finally {
    world.close();
  }
});

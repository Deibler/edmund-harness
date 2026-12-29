/**
 * A sign-in link is texted into the conversation, and the conversation is what
 * the model reads. For half an hour whoever has the link has the conversation,
 * so no reader may pass one on: not to the model, and not to a search that can
 * be asked for it a letter at a time.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getMessagesBefore, getRecentMessages } from "../src/imessage/history.ts";
import {
  findRecentMessageByText,
  latestMessageInGuids,
  resolveMessageGuid,
} from "../src/imessage/participants.ts";
import { recentReactionsToMe } from "../src/imessage/reactions.ts";
import { lookupReplyContext } from "../src/imessage/reply-lookup.ts";
import { getMessage, searchMessages } from "../src/imessage/search.ts";
import { readBacklog } from "../src/imessage/watcher.ts";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { Indexer } from "../src/memory/indexer.ts";
import { VectorStore } from "../src/memory/vector-store.ts";
import { withoutSignIn } from "../src/util/sign-in-text.ts";
import { sideTranscriptOf } from "../src/webchat/transcript.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, dmOf, keyOf } from "./helpers/chat-world.ts";

const ROBIN = PEOPLE.operator.handle;
const CHAT = dmOf(ROBIN);
const KEY = keyOf(ROBIN);
const FAR = Number.MAX_SAFE_INTEGER;

let site: ChatSite;
let ticket: string;
let code: string;
let linkGuid: string;
let codeGuid: string;
const start = Date.now() - 60_000;

beforeEach(() => {
  site = new ChatSite();
  const { world } = site;
  ({ ticket, code } = world.deps.access.invite(KEY));
  const link = `https://chat.example.com/open#${ticket}`;
  const how = `On another computer, go to chat.example.com and enter ${code}. The link and the code work once, within 30 minutes.`;
  linkGuid = world.text(CHAT, { from: null, text: link, atMs: start });
  codeGuid = world.text(CHAT, { from: null, text: how, atMs: start + 1_000 });
  world.tapback(CHAT, linkGuid, ROBIN, 2_000, start + 2_000);
  // A phone without tapbacks sends one as words.
  world.text(CHAT, { from: ROBIN, text: `Loved “${link}”`, atMs: start + 3_000 });
  world.text(CHAT, { from: ROBIN, text: `Liked “${how}”`, atMs: start + 4_000 });
  // And the same on the website, in the conversation and in a task.
  for (const sessionKey of [KEY, `${KEY}#task:11111111-1111-4111-8111-111111111111`]) {
    world.deps.store.say({ sessionKey, chatGuid: CHAT, body: `${link}\n${how}` });
  }
  world.deps.chatDb.side = sideTranscriptOf(world.deps.store);
});
afterEach(() => site.close());

/** Nothing here opens the site, in whole or in a part worth having. */
function expectHidden(what: string, read: unknown): void {
  const text = JSON.stringify(read);
  expect([what, text.length > 20]).toEqual([what, true]);
  for (const secret of [ticket.slice(0, 12), ticket.slice(-12), code, code.slice(0, 7)]) {
    expect([what, text.includes(secret)]).toEqual([what, false]);
  }
}

describe("a sign-in link and its code", () => {
  test("are in nothing that reads the conversation", () => {
    const { chatDb } = site.world.deps;
    const all = { chatGuids: [CHAT], limit: 50 };
    const reads: Record<string, unknown> = {
      recent: getRecentMessages(chatDb, CHAT, FAR, 50),
      before: getMessagesBefore(chatDb, CHAT, FAR, 50),
      "a task's own lines": chatDb.side?.inTasks(KEY, FAR, 50),
      search: searchMessages(chatDb, all),
      "search for the words around it": searchMessages(chatDb, { ...all, query: "enter" }),
      "one message": [linkGuid, codeGuid].map((guid) => getMessage(chatDb, guid)),
      "what was replied to": [linkGuid, codeGuid].map((guid) => lookupReplyContext(chatDb, guid)),
      "what was reacted to": recentReactionsToMe(chatDb, [CHAT], { sinceMs: start - 1_000 }),
      newest: latestMessageInGuids(chatDb, [CHAT]),
      "by its id": [linkGuid, codeGuid].map((guid) => resolveMessageGuid(chatDb, guid)),
      "by its words": findRecentMessageByText(chatDb, [CHAT], "On another computer"),
    };
    for (const [what, read] of Object.entries(reads)) expectHidden(what, read);
    // Two texts, a tapback, two reactions as words, and one on the website.
    expect(getRecentMessages(chatDb, CHAT, FAR, 50)).toHaveLength(6);
  });

  test("are not kept in the recall index, from Messages or from the website", async () => {
    const { deps, dir, messages } = site.world;
    messages.exec("ALTER TABLE attachment ADD COLUMN user_info BLOB");
    const store = new VectorStore(join(dir, "recall.sqlite"));
    const embedded: string[] = [];
    class Listening extends HashEmbedProvider {
      override embed(texts: string[]) {
        embedded.push(...texts);
        return super.embed(texts);
      }
    }
    store.resetIfModelChanged("hash", 32);
    const cfg = { maxChars: 2_000, minChars: 1, batchSize: 8, chunkSize: 500, backfillDays: 0 };
    const indexer = new Indexer(deps.chatDb, store, new Listening("hash", 32), cfg, undefined);
    indexer.attachTranscript({
      name: "webchat",
      said: "on the website",
      rowsAfter: (id, limit) =>
        deps.store.rowsAfter(id, limit).map((m) => ({ ...m, fromHandle: m.fromHandle })),
    });
    try {
      await indexer.tick();
      expect(embedded.filter((t) => t.includes("/open#hidden")).length).toBeGreaterThanOrEqual(3);
      expectHidden("recall", embedded);
    } finally {
      store.close();
    }
  });

  test("cannot be found by searching for them, on the site or by the assistant", async () => {
    const { chatDb } = site.world.deps;
    const { cookie } = site.world.signIn(ROBIN);
    for (const guess of [ticket, ticket.slice(0, 3), code, code.slice(0, 5), `enter ${code[0]}`]) {
      expect(searchMessages(chatDb, { chatGuids: [CHAT], query: guess, limit: 50 }).hits).toEqual(
        [],
      );
      expect(findRecentMessageByText(chatDb, [CHAT], guess)).toBeNull();
      const found = await site.json<{ items: unknown[] }>(
        `/api/search?q=${encodeURIComponent(guess)}`,
        cookie,
      );
      expect(found.items).toEqual([]);
    }
  });

  test("leave the message they were in to be found by the words that are shown", () => {
    const { chatDb } = site.world.deps;
    const found = (words: string) =>
      findRecentMessageByText(chatDb, [CHAT], words, { requireFromMe: true })?.messageGuid;
    expect(found("chat.example.com/open#hidden")).toBe(linkGuid);
    expect(found("and enter (code). The link")).toBe(codeGuid);
  });
});

test("a reaction that arrives as words does not bring the link in, and our own rows stay whole", () => {
  const { chatDb } = site.world.deps;
  site.world.messages.exec("ALTER TABLE attachment ADD COLUMN user_info BLOB");
  site.world.messages.exec("ALTER TABLE message ADD COLUMN service TEXT");
  site.world.messages.exec(`UPDATE chat SET chat_identifier = '${ROBIN}'`);
  const { messages } = readBacklog({ chatDb, startCursor: 0 });
  const theirs = messages.filter((m) => !m.fromMe).map((m) => m.text);
  expect(theirs.filter((t) => /^(Loved|Liked)/.test(t))).toHaveLength(2);
  expectHidden("what comes in", theirs);
  // The echo check compares these with what was sent.
  const ours = messages.filter((m) => m.fromMe).map((m) => m.text);
  expect(ours[0]).toEndWith(`#${ticket}`);
});

test("what a person writes themselves is left as they wrote it", () => {
  const part = "The part is BCD-FGH-JKL, order it from https://shop.example.com/open#prices";
  expect(withoutSignIn(part, false)).toBe(part);
  expect(withoutSignIn("the link https://chat.example.com/open", false)).toEndWith("/open");
});

/**
 * Who reads the text of a message, and does not hide a sign-in in it. A new
 * reader is not on this list, and so has to hide it or say here why not.
 */
const RAW_READERS: Record<string, { calls: number; because: string }> = {
  "src/imessage/watcher.ts": {
    calls: 1,
    because: "hides it on the next line; our own rows are compared with what was sent",
  },
  "src/imessage/edit-confirm.ts": {
    calls: 1,
    because: "compares an edit with what it became, and tells nobody the text",
  },
  "src/gating/address-check.ts": {
    calls: 2,
    because: "groups only, where no invitation is ever sent; the text is only tested",
  },
  "src/recovery/turn.ts": { calls: 1, because: "only what the person wrote" },
  "src/scheduler/reception.ts": { calls: 1, because: "compares it with a reminder's own text" },
  "src/ideation/delivery.ts": { calls: 1, because: "only looks for one page's address in it" },
  "src/webchat/offer.ts": { calls: 0, because: "only asks when some words were sent" },
  "dashboard/server/chat/texts.ts": {
    calls: 1,
    because: "the person's own page, which shows it through shownSignIn",
  },
  "scripts/memory-readout.ts": { calls: 1, because: "counts complaints; prints no text" },
};

describe("every reader of a message's text", () => {
  /** Unhidden reads in one file: decoded without the mask around it, or the column by itself. */
  const rawReads = (source: string): { calls: number; undecoded: boolean } => {
    const pieces = source.split(/\bdecodeMessageText\(/);
    const calls = pieces.slice(0, -1).filter((before) => !/withoutSignIn\(\s*$/.test(before));
    return {
      calls: calls.length,
      undecoded: /\battributedBody\b/i.test(source) && pieces.length === 1,
    };
  };
  const root = join(import.meta.dir, "..");
  const readers = () =>
    ["src", "dashboard/server", "cli", "scripts", "skills"].flatMap((dir) =>
      [...new Bun.Glob(`${dir}/**/*.{ts,tsx,py,sh}`).scanSync({ cwd: root })]
        .filter((file) => file !== "src/imessage/decode.ts" && !file.includes("node_modules"))
        .map((file) => ({ file, ...rawReads(readFileSync(join(root, file), "utf8")) }))
        .filter((r) => r.calls > 0 || r.undecoded),
    );

  test("hides a sign-in in it, or is on the list with a reason", () => {
    const found = Object.fromEntries(readers().map(({ file, calls }) => [file, calls]));
    const listed = Object.entries(RAW_READERS).map(([file, { calls }]) => [file, calls]);
    expect(found).toEqual(Object.fromEntries(listed));
  });

  test("is noticed when it is new", () => {
    expect(rawReads("text: decodeMessageText(r.text, r.body),")).toMatchObject({ calls: 1 });
    expect(rawReads("text: withoutSignIn(\n  decodeMessageText(r.text, r.body)),").calls).toBe(0);
    expect(rawReads('db.query("SELECT text, attributedBody FROM message")').undecoded).toBe(true);
  });
});

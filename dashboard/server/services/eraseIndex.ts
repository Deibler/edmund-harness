import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import { VectorStore } from "../../../src/memory/vector-store.ts";
import { sandboxDir } from "../../../src/persona/sandbox.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import { type SessionKey, chatIdFromKey, isGroupSession } from "../../../src/sessions/key.ts";
import { chatGuidsForSession } from "../../../src/sessions/session-scope.ts";

/**
 * Erasing one conversation from the search index. The daemon searches and
 * writes the same file meanwhile, and the dashboard has one thread, so the
 * rows go a slice at a time with a rest between them.
 */
const SLICE = 100;
const REST_MS = 20;
/** How long the person waits for it. A longer erase goes on after the answer. */
const ANSWER_WITHIN_MS = 20_000;
/** The indexer looks for what is new about once a minute. */
const LATE = { everyMs: 30_000, atLeastMs: 3 * 60_000, atMostMs: 60 * 60_000 };

/** Where the index files what is theirs: under their chats, and under their files. */
export type IndexedAs = { chats: string[]; prefixes: string[] };

/** Asked before anything is removed: whose a folder is can be read from what is in it. */
export function indexedAs(args: {
  sessionKey: SessionKey;
  chatDb: ChatDb;
  contacts: ContactBook;
  /** The name of their notes file. */
  notes: string | null;
}): IndexedAs {
  const { sessionKey, notes } = args;
  const chats = new Set(chatGuidsForSession(sessionKey, args.chatDb, args.contacts));
  // What a one-to-one chat is called now, should chat.db no longer have it.
  if (!isGroupSession(sessionKey)) chats.add(`any;-;${chatIdFromKey(sessionKey)}`);
  const prefixes = [`artifact:sandbox/${basename(sandboxDir(sessionKey))}/`];
  if (notes) prefixes.push(`person:${notes}#`, `person:archive/${notes}#`);
  return { chats: [...chats].filter(Boolean), prefixes };
}

/** What to say of it in the result. Throws when the index is not where the config says. */
export async function eraseFromIndex(
  config: Config,
  chatDb: ChatDb,
  theirs: IndexedAs,
): Promise<string | null> {
  const path = resolve(config.paths.data_dir, "db", config.memory_recall.index_db);
  // Opening it would make an empty one, and an empty one has nothing to erase.
  if (!existsSync(path)) throw new Error(`there is no search index at ${path}`);
  const erasedAtMs = Date.now();
  const newest =
    chatDb.query<{ id: number | null }>("SELECT MAX(ROWID) AS id FROM message").get()?.id ?? 0;

  const store = new VectorStore(path);
  let gone = 0;
  // A note can be dated ahead of today, so the first time takes all there is.
  const all = emptyIndex(store, theirs, Number.MAX_SAFE_INTEGER, (rows) => {
    gone += rows;
  });
  all
    .then(() => takeLateRows(store, theirs, { erasedAtMs, newest }))
    .catch((err) => console.error("[portal] the search index was not fully erased:", err))
    .finally(() => store.close());
  const done = await Promise.race([
    all.then(() => true),
    Bun.sleep(ANSWER_WITHIN_MS).then(() => false),
  ]);
  if (!done) return `search index: ${gone} entries so far, the rest within minutes`;
  return gone > 0 ? `${gone} search-index ${gone === 1 ? "entry" : "entries"}` : null;
}

export async function emptyIndex(
  store: VectorStore,
  theirs: IndexedAs,
  untilMs: number,
  took?: (rows: number) => void,
): Promise<void> {
  for (;;) {
    const refs = store.refsOf(theirs, untilMs, SLICE);
    if (refs.length === 0) return;
    store.deleteRefs(refs);
    took?.(refs.length);
    await Bun.sleep(REST_MS);
  }
}

/**
 * What was said just before the erase, or was being indexed as it ran, reaches
 * the index afterwards. Take that too, until the indexer has passed it all.
 */
export async function takeLateRows(
  store: VectorStore,
  theirs: IndexedAs,
  erased: { erasedAtMs: number; newest: number },
  late = LATE,
): Promise<void> {
  for (;;) {
    await Bun.sleep(late.everyMs);
    const passed = store.getWatermark("msg.rowid") >= erased.newest;
    await emptyIndex(store, theirs, erased.erasedAtMs);
    const forMs = Date.now() - erased.erasedAtMs;
    if (passed && forMs >= late.atLeastMs) return;
    if (forMs >= late.atMostMs) throw new Error("the indexer did not catch up");
  }
}

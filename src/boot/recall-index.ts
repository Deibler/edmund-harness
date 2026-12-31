/**
 * The recall index and everything that reads or writes it in bulk: the search
 * cache, the embedder and the indexer. It belongs to one process, which is
 * not the daemon (recall-process.ts, and recall-client.ts for why).
 */
import { basename, resolve } from "node:path";
import type { Config } from "../config/config.ts";
import { ChatDb } from "../imessage/db.ts";
import { type AutoRecallResult, autoRecall, prepareQuery } from "../memory/auto-recall.ts";
import { type EmbedProvider, embedQuery, makeProvider } from "../memory/embed-provider.ts";
import { Indexer } from "../memory/indexer.ts";
import { QueryAhead } from "../memory/query-ahead.ts";
import type { IndexTick, RecallOptions } from "../memory/recall-asks.ts";
import type { ToolSearch, ToolSearchAnswer } from "../memory/recall-socket.ts";
import { recallSnapshotPath } from "../memory/vector-snapshot.ts";
import { VectorStore, normalize } from "../memory/vector-store.ts";
import { GROUPS_DIR, PEOPLE_DIR, PERSONA_DIR } from "../model/persona.ts";
import { sandboxDir } from "../persona/sandbox.ts";
import { AddressBook } from "../sessions/address-book.ts";
import { ContactBook } from "../sessions/contacts.ts";
import type { SessionKey } from "../sessions/key.ts";
import { LearnedNames } from "../sessions/learned-names.ts";
import { chatGuidsForSession } from "../sessions/session-scope.ts";
import { StateStore } from "../sessions/store.ts";
import { SmsStore } from "../sms/store.ts";
import { every } from "../util/every.ts";
import { log } from "../util/log.ts";
import { WebChatStore } from "../webchat/store.ts";

export type RecallIndex = {
  recall(text: string, opts: RecallOptions): Promise<AutoRecallResult>;
  /** Start on a message before its recall is asked for. */
  prepare(text: string): void;
  search(ask: ToolSearch): Promise<ToolSearchAnswer>;
  tick(): Promise<IndexTick>;
  warm(): void;
  close(): void;
};

export function openRecallIndex(config: Config, provider = providerFor(config)): RecallIndex {
  const cfg = config.memory_recall;
  const dataDir = config.paths.data_dir;
  // Never evicted (0), and the one process that writes the snapshot the next
  // start loads it from (memory/vector-snapshot.ts).
  const store = new VectorStore(resolve(dataDir, "db", cfg.index_db), 0, {
    snapshot: { path: recallSnapshotPath(dataDir), write: true },
  });
  // Idempotency: if the configured embedding model changed since last
  // boot, reset the indexer watermarks so the new model gets full
  // coverage. Old-model rows are PURGED (same-dim models would
  // otherwise poison searches — dim filtering can't tell them apart).
  if (store.resetIfModelChanged(cfg.model, cfg.dim)) {
    console.log(
      `[recall] embedding model changed → reset watermarks (model=${cfg.model}, dim=${cfg.dim}). Backfill will re-run with the new model.`,
    );
  }
  void loadCache(store);
  void checkShadow(store);
  const keeping = every(3_600_000, "keep the recall snapshot fresh", () =>
    store.keepSnapshotFresh(),
  );
  keeping.unref();
  const chatDb = new ChatDb(config.paths.chat_db);
  const indexer = indexerFor(config, chatDb, store, provider);
  const ahead = new QueryAhead((text) =>
    prepareQuery(text, provider, store, config.identity.names),
  );
  return {
    prepare: (text) => ahead.start(text),
    recall: async (text, opts) =>
      autoRecall(text, provider, store, { ...opts, prepared: await ahead.take(text) }),
    search: (ask) => searchForTool(store, provider, ask),
    tick: () => indexer.tick(),
    warm: () => provider.warm?.(),
    close: () => {
      clearInterval(keeping);
      store.close();
    },
  };
}

function providerFor(config: Config): EmbedProvider {
  const cfg = config.memory_recall;
  return makeProvider({
    provider: cfg.provider,
    model: cfg.model,
    dim: cfg.dim,
    ollamaEndpoint: cfg.ollama_endpoint,
    openaiKey: config.keys.openai,
  });
}

/** A slice at a time, so a message that arrives meanwhile is heard and waits
 *  for it only so long (autoRecall). */
async function loadCache(store: VectorStore): Promise<void> {
  try {
    await store.warmCache();
    const warm = store.lastWarm;
    if (!warm) return;
    console.log(
      `[recall] search cache ready rows=${warm.rows} from=${warm.source} fetched=${warm.fetched} dropped=${warm.dropped} ms=${warm.ms}${warm.snapshotSkipped ? ` snapshot_skipped="${warm.snapshotSkipped}"` : ""}`,
    );
  } catch (err) {
    console.warn("[recall] cache warm-up failed", err);
  }
}

/** This is the one process that repairs the FTS shadow; every MCP server and
 *  background job opens the same file read-mostly. */
async function checkShadow(store: VectorStore): Promise<void> {
  try {
    const { drift, checkMs } = await store.repairShadowOffThread();
    console.log(
      `[recall] FTS shadow checked off the thread result=${drift ? "rebuilt" : "sound"} check_ms=${checkMs}`,
    );
  } catch (err) {
    console.warn("[recall] FTS shadow check failed", err);
  }
}

async function searchForTool(
  store: VectorStore,
  provider: EmbedProvider,
  { text, ...opts }: ToolSearch,
): Promise<ToolSearchAnswer> {
  let qvec: Float32Array;
  try {
    qvec = normalize((await embedQuery(provider, [text])).vectors[0]!);
  } catch (e) {
    return { error: `embed failed: ${(e as Error).message}` };
  }
  // Free once the index is in memory; a search that finds it part-way in
  // would finish the load in one block.
  await store.warmCache();
  return { hits: store.search(qvec, { ...opts, queryText: text }), rows: store.count() };
}

function indexerFor(
  config: Config,
  chatDb: ChatDb,
  store: VectorStore,
  provider: EmbedProvider,
): Indexer {
  const cfg = config.memory_recall;
  const dataDir = config.paths.data_dir;
  const state = new StateStore(dataDir);
  const contacts = new ContactBook(config.contacts, new AddressBook(), new LearnedNames(dataDir));
  // sandbox-dir → real chat.guid resolver for the artifact indexer.
  // Rebuilt at each call so newly-enrolled sessions are picked up
  // without a restart.
  const resolveSandboxDir = (dirName: string): string | null => {
    for (const s of state.listSessions()) {
      const key = s.sessionKey as SessionKey;
      if (basename(sandboxDir(key)) !== dirName) continue;
      try {
        return chatGuidsForSession(key, chatDb, contacts)[0] ?? null;
      } catch {
        return null;
      }
    }
    return null;
  };
  const indexer = new Indexer(
    chatDb,
    store,
    provider,
    {
      maxChars: cfg.max_chars,
      minChars: cfg.min_chars,
      batchSize: cfg.batch_size,
      chunkSize: cfg.chunk_size,
      backfillDays: cfg.backfill_days,
      sandboxRoot: "sandbox",
    },
    PEOPLE_DIR,
    resolveSandboxDir,
    GROUPS_DIR,
    // SOUL.md + persona/archive/SOUL.md. Indexed globally so the self-notes
    // the archiver moves out of the live prompt stay reachable in every
    // conversation rather than only the one they were written in.
    PERSONA_DIR,
  );
  // The text-message line's transcript is indexed beside chat.db's.
  if (config.sms.enabled) {
    const smsTranscript = new SmsStore(dataDir);
    indexer.attachSms((afterId, limit) => smsTranscript.rowsAfter(afterId, limit));
  }
  // What was said on the website, under the chat its texts are under.
  if (config.webchat.enabled) {
    const website = new WebChatStore(dataDir);
    indexer.attachTranscript({
      name: "web",
      said: "on the website",
      rowsAfter: (afterId, limit) => website.rowsAfter(afterId, limit),
    });
  }
  log.info("recall", "index open", { provider: cfg.provider, model: cfg.model });
  return indexer;
}

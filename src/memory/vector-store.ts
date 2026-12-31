/**
 * Vector store for semantic recall. Backed by bun:sqlite — vectors are
 * stored as Float32 BLOBs, similarity is computed in JS via cosine
 * (vectors are inserted pre-normalized so it reduces to a dot product).
 *
 * No sqlite-vec dependency: full-scan cosine is fine up to several
 * hundred thousand rows for an iMessage-volume index. If/when the
 * store grows past that, swap the search() inner loop for sqlite-vec.
 */

import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../db/open.ts";
import { log } from "../util/log.ts";
import { readVectorSnapshot, writeVectorSnapshot } from "./vector-snapshot.ts";
import { type TableRow, VectorCache, type VectorTable } from "./vector-table.ts";
import { WordSearch } from "./word-search.ts";

/** `self-file` is SOUL.md and its archive — Edmund's notes about himself.
 *  Unlike `person-file` it is NOT scoped to a chat: it is relevant in every
 *  conversation, so its rows carry a null chat_guid and reach recall through
 *  the global pass. */
/**
 * `skill` rows hold one skill's name + description — the same catalogue line
 * the model reads. Indexed so the RIGHT skill can be surfaced at the moment
 * of intent, instead of relying on the model to think of calling list_skills.
 * Measured over four months: skills were read on ~5% of turns, and 82% of
 * those reads were the four skills the system prompt names explicitly.
 * Discovery was not happening on its own.
 */
export type RowKind = "message" | "person-file" | "artifact" | "summary" | "self-file" | "skill";

/**
 * The ref prefixes each chunked kind is written under (memory/indexer.ts).
 * Only countDocsByKind reads this, and it checks the claim on every use.
 */
const REF_PREFIXES: Partial<Record<RowKind, readonly string[]>> = {
  artifact: ["artifact:"],
  "person-file": ["person:", "group:"],
};

/** The document a chunk ref belongs to: the ref up to its `#<seq>`. */
const DOC_OF_REF =
  "CASE WHEN instr(ref, '#') > 0 THEN substr(ref, 1, instr(ref, '#') - 1) ELSE ref END";

export type IndexRow = {
  /** Stable identifier for the row's source (e.g. `msg:<guid>`, `person:<handle>`, `artifact:<path>`). */
  ref: string;
  kind: RowKind;
  /** iMessage chat.guid for scope filtering; null for non-message rows. */
  chatGuid: string | null;
  /** Sender handle for scope filtering; null for non-message rows. */
  sender: string | null;
  /** Unix ms — message date, file mtime, etc. */
  ts: number;
  /** Pre-truncated text the model will see in the result. */
  text: string;
  /** Pre-normalized embedding (unit length). */
  vec: Float32Array;
  /** Model id that produced the vector. */
  model: string;
};

export type SearchScope =
  | {
      kind: "this-chat";
      chatGuid: string;
      /**
       * Other chats that are the same conversation: a person's second
       * chat.db row, or their conversation on the other line (iMessage and
       * the text-message line are separate sessions with one person in them).
       */
      also?: string[];
      /** Verified live chunks only. The index has no chat GUID for
       * email slugs and may have a bare SID for older SMS groups. */
      ownProfileRefs?: ReadonlySet<string>;
    }
  | { kind: "global" }
  | { kind: "person"; sender: string }
  | { kind: "kind"; rowKind: RowKind };

export type SearchOptions = {
  /** Additional visibility test after scope checks, before ranking and limits. */
  includeRow?: (row: Pick<IndexRow, "ref" | "kind" | "chatGuid" | "ts">) => boolean;
  scope: SearchScope;
  /** Inclusive lower bound on ts (unix ms). */
  sinceMs?: number;
  /** Inclusive upper bound on ts (unix ms). Useful for "deep memory"
   *  queries that want only messages older than N days. */
  untilMs?: number;
  /** Restrict to one row kind even within scope (default: all kinds). */
  rowKinds?: RowKind[];
  /** Additional filter on sender. Combined with `scope` via AND — used
   *  to narrow a this-chat search to a specific participant in groups
   *  ("what has Jordan said in this group about X"). */
  senderFilter?: string;
  /** Max results returned. */
  limit?: number;
  /** Min cosine score in [-1, 1] before a row is included. */
  minScore?: number;
  /**
   * Temporal weighting. When set, ranking score becomes
   *   cosine * (1 + recencyBoost * exp(-age_ms / recencyHalfLifeMs))
   * where age_ms = nowMs - ts. Both fields must be set together;
   * unset means no weighting (raw cosine). The original cosine score
   * is preserved on each `SearchHit` as `score` — the boosted figure
   * is exposed as `rankScore`.
   */
  recencyHalfLifeMs?: number;
  recencyBoost?: number;
  /** Override of "now" for deterministic tests. */
  nowMs?: number;
  /**
   * Maximal Marginal Relevance reranking. After cosine ranking, picks
   * are made greedily to balance relevance to the query AND novelty vs.
   * already-picked hits. `mmrLambda` in [0, 1]: 1 = pure relevance
   * (no diversity), 0 = pure diversity. Defaults to no reranking
   * (returns whatever `limit` rows scored highest by cosine/recency).
   */
  mmrLambda?: number;
  /**
   * Hard de-duplication threshold. Two hits whose pairwise cosine is
   * ≥ this value are treated as near-duplicates — the lower-scoring
   * one is dropped from the result set. Applied after MMR if both are
   * set. Range [0, 1].
   */
  dedupThreshold?: number;
  /**
   * Context-window cutoff (unix ms). Messages older than this fall
   * outside the model's directly-readable context — for the daemon,
   * that's the `last_compact_at_ms` boundary. Hits older than the
   * cutoff get an additional multiplicative boost via
   * `outsideContextBoost`, surfacing content the model otherwise
   * couldn't see except through a summary.
   */
  contextCutoffMs?: number;
  /**
   * Strength of the outside-context boost. Combined as
   *   rankScore *= (1 + outsideContextBoost) when ts < contextCutoffMs.
   * 0 = disabled. 1.0 = pre-cutoff hits get up to 2× the same-cosine
   * post-cutoff hit. Stacks multiplicatively with the recency boost,
   * but the two operate on opposite ends of the timeline so they
   * don't fight each other in practice.
   */
  outsideContextBoost?: number;
  /**
   * Raw query TEXT for the sparse (BM25/FTS5) leg of hybrid search.
   * When set, dense and sparse candidate lists are fused with
   * Reciprocal Rank Fusion (k=60) before the MMR/dedup pipeline —
   * BM25 rescues exact names, numbers, and rare terms that dense
   * vectors miss; dense rescues paraphrases BM25 can't see. A hit
   * below `minScore` on cosine survives only if the sparse leg
   * independently ranked it. Unset = pure dense (legacy behavior).
   */
  queryText?: string;
  /**
   * False: a sparse hit must clear `minScore` like a dense one, so the
   * sparse leg only reorders. For recall nobody asked for: replaying 128
   * real inbound messages on 2026-10-23, 86% of auto-recall hits were
   * sparse rescues under the 0.7 floor (median cosine 0.57), matched on a
   * shared word ("just", "give", a group member's name), and none of a
   * sample of 14 was on topic. Default true: semantic_search keeps it, the
   * model asked and sees the scores.
   */
  sparseRescue?: boolean;
  /** The BM25 candidates for `queryText`, when the caller already has them
   *  (sparseCandidates). Every auto-recall leg searches the same text with
   *  the same global MATCH and limit, so one lookup serves them all instead
   *  of one per leg (63-175 ms each, measured 2026-10-29). */
  sparseRefsRanked?: string[];
};

export type SearchHit = {
  ref: string;
  kind: RowKind;
  chatGuid: string | null;
  sender: string | null;
  ts: number;
  text: string;
  /** Raw cosine score in [-1, 1] — never modified by recency. */
  score: number;
  /** Ranking score actually used to order results. Equals `score` when
   *  no recency weighting was applied; otherwise `score * (1 + boost *
   *  exp(-age/halfLife))`. */
  rankScore: number;
};

/**
 * Where a store keeps its cache between runs (memory/vector-snapshot.ts).
 * Every store may read the file; only one that says `write` replaces it.
 */
export type SnapshotOptions = {
  path: string;
  write?: boolean;
  /** Older than this and the load goes to the index instead. */
  maxAgeMs?: number;
  /** Refs held against the index between pauses. */
  sliceRefs?: number;
};

/** A snapshot is not used past this age: whatever went unnoticed in it is
 *  gone within the week. */
const SNAPSHOT_MAX_AGE_MS = 7 * 86_400_000;
/** Written again once it is this old, so that no start finds it past the age
 *  above. Until 2026-12-25 it was kept through any number of quick starts, and
 *  the first one a week on would have read the index instead: 40 s without
 *  recall. */
const SNAPSHOT_REWRITE_MS = 86_400_000;
/** Rewrite the snapshot once a load had to fetch or drop this share of it. */
const SNAPSHOT_STALE_SHARE = 0.05;
const SNAPSHOT_STALE_ROWS = 5_000;
/** Refs read from the primary key's index between pauses. */
const RECONCILE_SLICE = 50_000;

/** Map entries the boot check looks at; fewer than this and it looks at all. */
const MISFILED_SAMPLE = 256;

/** More than a cosine read from the cache's rounded vectors was ever off:
 *  0.003 over 50 real messages against the live index (2026-12-25). */
const ROUNDING = 0.01;

export const pauseForOthers = () => new Promise<void>((r) => setTimeout(r, 0));

/** Where the FTS shadow and its map disagree with `rows`. */
export type ShadowDrift = { rows: number; fts: number; mapped: number; misfiled: number };

/** The check reads the index from a cold disk; it has never taken a minute. */
const SHADOW_CHECK_TIMEOUT_MS = 5 * 60_000;

export class VectorStore {
  private db: Database;
  private readonly path: string;
  private cacheIdleTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Every row's vector and fields in memory (`VectorCache`), loaded on the
   * first search or by `warmCache`. The text stays on disk: it is most of
   * the file, and only the hits a search returns need it (`withText`).
   *
   * Other processes write the same index. Before every search we check
   * `PRAGMA data_version`; if any other connection has written since our
   * last reload, the rows above our rowid watermark are read into the cache.
   * This process's own writes go through `upsert` and `deleteRefs`, which
   * change the cache with the index.
   */
  private cache: VectorCache | null = null;
  /** A snapshot's rows while they are being held against the index. */
  private filling: Filling | null = null;
  /** SQLite rowid watermark for the cache. Used for incremental delta loads. */
  private cacheRowidWatermark = 0;
  /** False while a `warmCache` slice-by-slice load is part-way through. */
  private cacheComplete = false;
  /** Last seen `PRAGMA data_version` value. Bumps when *other*
   *  connections write. Lets us detect cross-process changes cheaply. */
  private cacheDataVersion = 0;
  /** The load in progress, while `warmCache` is part-way through one. */
  private warming: Promise<void> | null = null;
  private readonly snapshot: SnapshotOptions | null;
  private snapshotWriting = false;
  /** When the snapshot on disk was made, as far as this store knows. */
  private snapshotAtMs = 0;
  private readonly words: WordSearch;
  /** How the last `warmCache` filled the cache, for the log and the tests. */
  lastWarm: {
    source: "snapshot" | "index";
    rows: number;
    fetched: number;
    dropped: number;
    ms: number;
    /** Why the snapshot was not used, when there was one to try. */
    snapshotSkipped?: string;
  } | null = null;

  constructor(
    path: string,
    private readonly cacheIdleMs = 10 * 60_000,
    /** `repair`: rebuild the FTS shadow when it disagrees with `rows`, before
     *  the constructor returns. The daemon is the one process that repairs,
     *  and does it off its thread instead (`repairShadowOffThread`): this
     *  form is for a caller with nothing else to do. Every MCP server and background
     *  job opens this store too, and when each of them rebuilt on open,
     *  unlocked and outside a transaction, their rebuilds interleaved with
     *  the daemon's writes: on 2026-09-24 the rowid map held 933 entries for
     *  104,658 rows, and every semantic_search paid a 5-34 s rebuild. */
    opts: { repair?: boolean; snapshot?: SnapshotOptions } = {},
  ) {
    this.snapshot = opts.snapshot ?? null;
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    // busy_timeout before WAL: other processes write this file constantly.
    this.db = openDb(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rows (
        ref       TEXT PRIMARY KEY,
        kind      TEXT NOT NULL,
        chat_guid TEXT,
        sender    TEXT,
        ts        INTEGER NOT NULL,
        text      TEXT NOT NULL,
        vec       BLOB NOT NULL,
        model     TEXT NOT NULL,
        dim       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS rows_kind_ts ON rows(kind, ts);
      CREATE INDEX IF NOT EXISTS rows_chat    ON rows(chat_guid);
      CREATE INDEX IF NOT EXISTS rows_sender  ON rows(sender);

      CREATE TABLE IF NOT EXISTS watermarks (
        key       TEXT PRIMARY KEY,
        value     INTEGER NOT NULL,
        updated   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watermark_strings (
        key     TEXT PRIMARY KEY,
        value   TEXT NOT NULL,
        updated INTEGER NOT NULL
      );
    `);
    // Sparse leg of hybrid search: an FTS5 shadow of (ref, text). BM25
    // catches exact names/numbers/rare terms that a 384-dim dense vector
    // reliably misses; fusing the two beats either alone in every category
    // measured on conversational memory (see docs/research/
    // memory-architecture-2026-07-28.md, report 3).
    this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS rows_fts
       USING fts5(ref UNINDEXED, text, tokenize='porter unicode61')`,
    );
    // FTS deliberately leaves `ref` unindexed, because it is metadata rather
    // than searchable text. Do not consequently locate a shadow row with
    // `WHERE ref = ?`: that is a full scan of the entire FTS table for every
    // upsert. The ordinary table below gives each ref an indexed route to the
    // FTS rowid, turning updates/deletes back into point lookups.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rows_fts_refs (
        ref       TEXT PRIMARY KEY,
        fts_rowid INTEGER UNIQUE NOT NULL
      );
    `);

    this.words = new WordSearch(this.db);

    // Only the repairing opener checks: a reader could not act on what it
    // found. Measured on a copy of the live index (2026-09-24): the rebuild
    // itself takes ~9 s.
    const drift = opts.repair ? this.shadowDrift() : null;
    if (drift) {
      const started = Date.now();
      this.rebuildShadows();
      log.warn("recall", "rebuilt the FTS shadow", { ...drift, ms: Date.now() - started });
    }
  }

  /**
   * Null when the FTS shadow and its rowid map agree with `rows`, otherwise
   * the counts that disagree. Checks counts, then that map entries name the
   * FTS row holding their own ref: a same-sized map can still point every
   * point update at the wrong document.
   *
   * It runs on the daemon's main thread before the daemon answers anyone, so
   * it reads nothing it does not need. Until 2026-11-26 it counted the FTS
   * table itself and checked every map entry, and both walk the text: 19.1 s
   * and 18.9 s on the live index (3.0 GB, 456,558 rows), 37 s of every start
   * with nothing else running. Now the FTS count comes from its `docsize`
   * table, one small row a document (0.19 s), and the map is checked at
   * `MISFILED_SAMPLE` entries spread evenly over it (889 took 2.2 s). What
   * misfiles a map is a rebuild interleaved with writes, which shifts nearly
   * every entry, so a spread sample sees it; a small index is checked whole.
   */
  private shadowDrift(): ShadowDrift | null {
    const count = (sql: string, ...args: number[]) =>
      this.db.prepare<{ n: number }, number[]>(sql).get(...args)?.n ?? 0;
    const rows = count("SELECT COUNT(*) AS n FROM rows");
    const fts = count("SELECT COUNT(*) AS n FROM rows_fts_docsize");
    const mapped = count("SELECT COUNT(*) AS n FROM rows_fts_refs");
    const every = Math.max(1, Math.floor(mapped / MISFILED_SAMPLE));
    const misfiled =
      rows === fts && fts === mapped
        ? count(
            `SELECT COUNT(*) AS n FROM rows_fts_refs AS map
               LEFT JOIN rows_fts AS fts ON fts.rowid = map.fts_rowid
              WHERE map.fts_rowid % ? = 0 AND fts.ref IS NOT map.ref`,
            every,
          )
        : 0;
    if (rows === fts && fts === mapped && misfiled === 0) return null;
    return { rows, fts, mapped, misfiled };
  }

  /** The check alone, for the process that runs it off the daemon's thread
   *  (shadow-check-child.ts). */
  checkShadow(): ShadowDrift | null {
    return this.shadowDrift();
  }

  /**
   * The daemon's check of the FTS shadow, without holding its thread: the
   * check runs in a process of its own, and only a rebuild (rare, and it has
   * to be this connection's) runs here.
   *
   * Until 2026-11-29 the daemon ran the check as it opened the store, before
   * it answered anyone. Measured on the live index that day (3.5 GB, 517,564
   * rows): 3.65 s read from the disk, of a boot that was ready in 5.3 s.
   * Nothing waits on the answer. The check finds a shadow some earlier run
   * left wrong, and the rebuild derives the shadow from `rows` whatever was
   * written to it meanwhile, so a daemon that serves for a few seconds
   * before it knows is where every earlier run already was.
   */
  async repairShadowOffThread(
    script: URL = new URL("./shadow-check-child.ts", import.meta.url),
    timeoutMs = SHADOW_CHECK_TIMEOUT_MS,
  ): Promise<{ drift: ShadowDrift | null; checkMs: number }> {
    const started = Date.now();
    const child = Bun.spawn([process.execPath, fileURLToPath(script), this.path], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    let drift: ShadowDrift | null;
    try {
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (timedOut) throw new Error(`no answer in ${Math.round(timeoutMs / 1000)} s`);
      if (code !== 0) throw new Error(`exit ${code}: ${err.trim().slice(0, 300)}`);
      const answer = JSON.parse(out) as { drift: ShadowDrift | null };
      if (!answer || !("drift" in answer)) throw new Error("the answer was not a check result");
      drift = answer.drift;
    } finally {
      clearTimeout(timer);
    }
    const checkMs = Date.now() - started;
    if (drift) {
      const rebuilding = Date.now();
      this.rebuildShadows();
      log.warn("recall", "rebuilt the FTS shadow", { ...drift, ms: Date.now() - rebuilding });
    }
    return { drift, checkMs };
  }

  /** Rebuild the FTS shadow and its rowid map from `rows`, as one IMMEDIATE
   *  transaction: other writers wait on busy_timeout instead of landing a
   *  point update between the FTS rebuild and the map rebuild (which is how
   *  a stale map sent updates to the wrong document). */
  private rebuildShadows(): void {
    this.db
      .transaction(() => {
        this.db.exec("DELETE FROM rows_fts_refs");
        this.db.exec("DELETE FROM rows_fts");
        this.db.exec("INSERT INTO rows_fts (ref, text) SELECT ref, text FROM rows");
        this.db.exec("INSERT INTO rows_fts_refs (ref, fts_rowid) SELECT ref, rowid FROM rows_fts");
      })
      .immediate();
  }

  close(): void {
    this.invalidateCache();
    this.db.close();
  }

  /**
   * Ensure the cache is current. Three phases:
   *
   *  1. Cold (no cache yet): full load. Slow first call (~10-50ms for
   *     a 20k-row index), but it pays for itself on every subsequent
   *     search.
   *  2. Warm + same data_version: cache is good, do nothing.
   *  3. Warm + bumped data_version: another connection wrote.
   *     Incrementally pull rows with rowid > our watermark and merge.
   *
   * This is what guarantees "new messages get new searches" — the bg
   * runner can insert a row from another process, and the very next
   * search in the daemon picks it up.
   */
  private ensureCache(): VectorCache {
    if (!this.cache || !this.cacheComplete) {
      // Cold, or left part-way by warmCache: finish the load now.
      this.cache ??= new VectorCache();
      const version = this.readDataVersion();
      this.refreshCacheFromRowid();
      this.cacheComplete = true;
      this.cacheDataVersion = version;
      return this.cache;
    }
    const currentVersion = this.readDataVersion();
    if (currentVersion !== this.cacheDataVersion) {
      this.refreshCacheFromRowid();
      this.cacheDataVersion = currentVersion;
    }
    return this.cache;
  }

  private readDataVersion(): number {
    const row = this.db.prepare<{ data_version: number }, []>(`PRAGMA data_version`).get();
    return row?.data_version ?? 0;
  }

  /**
   * Pull rows with `rowid > cacheRowidWatermark` into the cache, at most
   * `limit` of them (-1: all). Initial load (watermark=0) reads everything;
   * incremental loads read only rows committed since the last refresh.
   * Watermark is the MAX rowid we saw after this scan. Returns how many rows
   * it read. Iterates rather than `.all()`, so the decoded result set is not
   * held in memory beside the cache it is copied into.
   */
  private refreshCacheFromRowid(limit = -1): number {
    if (!this.cache) return 0;
    const rows = this.db
      .prepare<CacheDbRow, [number, number]>(
        `SELECT rowid AS rowid, ref, kind, chat_guid, sender, ts, vec, dim
         FROM rows WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      )
      .iterate(this.cacheRowidWatermark, limit);
    let maxRowid = this.cacheRowidWatermark;
    let read = 0;
    for (const r of rows) {
      read++;
      if (r.rowid > maxRowid) maxRowid = r.rowid;
      this.cache.set(tableRowOf(r));
    }
    this.cacheRowidWatermark = maxRowid;
    return read;
  }

  /**
   * Load the cache without holding the thread: from the snapshot when there
   * is one to use, and otherwise from the index a slice at a time, yielding
   * to the event loop between slices. bun:sqlite is synchronous, so a search
   * that finds the cache cold loads the whole index in one block: 23.6 s on
   * 2026-11-26, during which the process handled nothing else. The daemon
   * calls this at boot, and a session's search tool before it searches.
   *
   * A search that arrives part-way finishes the load itself (ensureCache),
   * in one block. A caller that can wait asks `whenWarm` first.
   */
  warmCache(sliceRows = 5_000): Promise<void> {
    if (this.warming) return this.warming;
    if (this.cache && this.cacheComplete) return Promise.resolve();
    const loading = this.loadCache(sliceRows).finally(() => {
      if (this.warming === loading) this.warming = null;
    });
    this.warming = loading;
    return loading;
  }

  /**
   * True once no load is in progress, false when `maxWaitMs` passes first.
   * It starts nothing: a store nobody is warming answers true at once, and
   * its first search loads the cache as it always has.
   */
  async whenWarm(maxWaitMs: number): Promise<boolean> {
    const loading = this.warming;
    if (!loading) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<boolean>((done) => {
      timer = setTimeout(() => done(false), maxWaitMs);
    });
    try {
      return await Promise.race([
        loading.then(
          () => true,
          () => true,
        ),
        waited,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async loadCache(sliceRows: number): Promise<void> {
    const started = performance.now();
    this.cache ??= new VectorCache();
    let fromSnapshot: { fetched: number; dropped: number } | null = null;
    let snapshotSkipped: string | undefined;
    if (this.snapshot && !this.cacheComplete && this.cacheRowidWatermark === 0) {
      const tried = await this.loadFromSnapshot(this.snapshot);
      if ("skipped" in tried) snapshotSkipped = tried.skipped;
      else fromSnapshot = tried;
    }
    let fetched = (fromSnapshot?.fetched ?? 0) + (await this.sliceFromIndex(sliceRows));
    if (!this.cache || !this.cacheComplete) return;
    // What the snapshot gave must be the index exactly. Checked only when
    // nothing else wrote meanwhile, so a write that landed between the last
    // slice and the count is not taken for a difference.
    if (fromSnapshot && this.readDataVersion() === this.cacheDataVersion) {
      const inIndex = this.count();
      if (inIndex !== this.cache.size && this.readDataVersion() === this.cacheDataVersion) {
        log.warn("recall", "the snapshot left the cache unlike the index; loading from the index", {
          cached: this.cache.size,
          indexed: inIndex,
        });
        this.cache = new VectorCache();
        this.cacheRowidWatermark = 0;
        this.cacheComplete = false;
        fromSnapshot = null;
        snapshotSkipped = "did not match the index";
        fetched = await this.sliceFromIndex(sliceRows);
        if (!this.cache || !this.cacheComplete) return;
      }
    }
    const rows = this.cache.size;
    this.lastWarm = {
      source: fromSnapshot ? "snapshot" : "index",
      rows,
      fetched,
      dropped: fromSnapshot?.dropped ?? 0,
      ms: Math.round(performance.now() - started),
      ...(snapshotSkipped ? { snapshotSkipped } : {}),
    };
    const churn = fetched + (fromSnapshot?.dropped ?? 0);
    const stale = churn > Math.max(SNAPSHOT_STALE_ROWS, rows * SNAPSHOT_STALE_SHARE);
    if (!fromSnapshot || stale) void this.writeSnapshot();
    else this.keepSnapshotFresh();
  }

  /** Write the snapshot again if it is a day old. For whoever holds the cache
   *  to call now and then: a process can run longer than a snapshot is good. */
  keepSnapshotFresh(nowMs = Date.now()): void {
    if (nowMs - this.snapshotAtMs >= SNAPSHOT_REWRITE_MS) void this.writeSnapshot();
  }

  /** Read the index from the high-water mark up, a slice at a time, until
   *  the cache is complete. Returns how many rows it read. */
  private async sliceFromIndex(sliceRows: number): Promise<number> {
    let fetched = 0;
    while (this.cache && !this.cacheComplete) {
      const version = this.readDataVersion();
      const read = this.refreshCacheFromRowid(sliceRows);
      fetched += read;
      if (read < sliceRows) {
        this.cacheComplete = true;
        this.cacheDataVersion = version;
        break;
      }
      await pauseForOthers();
    }
    return fetched;
  }

  /**
   * Fill the cache from the snapshot, holding every row of it against the
   * index. The index is read by ref and rowid from its primary key's index
   * alone (0.05 s for 456,558 rows): a row whose pair is in both is current,
   * since a rewrite gives a row a new rowid. A snapshot row the index no
   * longer has is left out. An index row the snapshot lacks is fetched: the
   * ones above the snapshot's high-water rowid by the same range read as
   * every later refresh, the others one by one.
   *
   * The rows become the cache only once the index has confirmed them, and a
   * write or a delete this process makes meanwhile is made to them as well
   * (`filling`). The high-water mark stays at zero until the end, so a search
   * that will not wait still loads the index whole.
   */
  private async loadFromSnapshot(
    snapshot: SnapshotOptions,
  ): Promise<{ fetched: number; dropped: number } | { skipped: string }> {
    let read: Awaited<ReturnType<typeof readVectorSnapshot>>;
    try {
      read = await readVectorSnapshot(snapshot.path, {
        maxAgeMs: snapshot.maxAgeMs ?? SNAPSHOT_MAX_AGE_MS,
      });
    } catch (err) {
      return { skipped: `unreadable: ${(err as Error).message}` };
    }
    if (!read.ok) return { skipped: read.reason };
    // A search loaded the index while the file was being read.
    if (!this.cache || this.cacheComplete || this.cacheRowidWatermark !== 0) {
      return { skipped: "the cache was loaded meanwhile" };
    }
    // Unconfirmed until the index has named them. What this process writes
    // or deletes meanwhile is done to these rows too.
    const { table, maxRowid } = read;
    this.snapshotAtMs = read.createdAtMs;
    const filling: Filling = { table, confirmed: new Uint8Array(table.end) };
    this.filling = filling;
    const slice = snapshot.sliceRefs ?? RECONCILE_SLICE;
    try {
      const page = this.db.prepare<{ ref: string; rowid: number }, [string, number]>(
        `SELECT ref, rowid AS rowid FROM rows WHERE ref > ? ORDER BY ref LIMIT ?`,
      );
      const stragglers: number[] = [];
      let after = "";
      for (;;) {
        if (!this.cache || this.cacheComplete || this.cacheRowidWatermark !== 0) {
          return { skipped: "the cache was loaded meanwhile" };
        }
        const pairs = page.all(after, slice);
        for (const { ref, rowid } of pairs) {
          const slot = table.slotOf(ref);
          if (slot >= 0 && table.rowid(slot) === rowid) filling.confirmed[slot] = 1;
          else if (rowid <= maxRowid) stragglers.push(rowid);
        }
        if (pairs.length < slice) break;
        after = pairs[pairs.length - 1]!.ref;
        await pauseForOthers();
      }
      // A snapshot that is mostly wrong is of another index: read this one.
      if (stragglers.length > Math.max(SNAPSHOT_STALE_ROWS, table.size * 0.2)) {
        return { skipped: "mostly unlike the index" };
      }
      let dropped = 0;
      for (let slot = 0; slot < filling.confirmed.length; slot++) {
        const ref = table.refAt(slot);
        if (ref !== null && !filling.confirmed[slot] && table.delete(ref)) dropped++;
      }
      this.cache.adopt(table);
      for (let at = 0; at < stragglers.length; at += 500) {
        const batch = stragglers.slice(at, at + 500);
        const rows = this.db
          .prepare<CacheDbRow, number[]>(
            `SELECT rowid AS rowid, ref, kind, chat_guid, sender, ts, vec, dim
               FROM rows WHERE rowid IN (${batch.map(() => "?").join(",")})`,
          )
          .all(...batch);
        for (const r of rows) this.cache.set(tableRowOf(r));
      }
      // From here the ordinary slices read everything above the snapshot.
      this.cacheRowidWatermark = maxRowid;
      return { fetched: stragglers.length, dropped };
    } finally {
      this.filling = null;
    }
  }

  /** Write the cache as the snapshot, a slice at a time. One at a time. */
  private async writeSnapshot(): Promise<void> {
    const snapshot = this.snapshot;
    if (!snapshot?.write || this.snapshotWriting || !this.cache || !this.cacheComplete) return;
    this.snapshotWriting = true;
    const started = performance.now();
    try {
      const table = this.cache.widest();
      if (!table) return;
      const createdAtMs = Date.now();
      const wrote = await writeVectorSnapshot(snapshot.path, table, {
        maxRowid: this.cacheRowidWatermark,
        createdAtMs,
      });
      this.snapshotAtMs = createdAtMs;
      log.info("recall", "search cache snapshot written", {
        rows: wrote.rows,
        mb: Math.round(wrote.bytes / 1_048_576),
        ms: Math.round(performance.now() - started),
      });
    } catch (err) {
      log.warn("recall", "search cache snapshot not written", { err: (err as Error).message });
    } finally {
      this.snapshotWriting = false;
    }
  }

  /** Drop the cache. Used by resetIfModelChanged so dim-mismatched
   *  rows don't linger in memory after a model swap. */
  invalidateCache(): void {
    if (this.cacheIdleTimer) clearTimeout(this.cacheIdleTimer);
    this.cacheIdleTimer = null;
    this.cache = null;
    this.cacheRowidWatermark = 0;
    this.cacheDataVersion = 0;
    this.cacheComplete = false;
  }

  /** A hot semantic-search cache is valuable during an active conversation,
   * but a process that searched once would otherwise hold it for good. Drop
   * it after a quiet period; the next search reloads it transparently. */
  private armCacheIdleEviction(): void {
    if (this.cacheIdleMs <= 0) return;
    if (this.cacheIdleTimer) clearTimeout(this.cacheIdleTimer);
    const timer = setTimeout(() => {
      if (this.cacheIdleTimer !== timer) return;
      this.cacheIdleTimer = null;
      this.cache = null;
      this.cacheRowidWatermark = 0;
      this.cacheDataVersion = 0;
      this.cacheComplete = false;
    }, this.cacheIdleMs);
    timer.unref?.();
    this.cacheIdleTimer = timer;
  }

  /** Insert or replace a batch of rows. Vectors must all share the same dim. */
  upsert(rows: IndexRow[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO rows
       (ref, kind, chat_guid, sender, ts, text, vec, model, dim)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const ftsRowid = this.db.prepare<{ fts_rowid: number }, [string]>(
      `SELECT fts_rowid FROM rows_fts_refs WHERE ref = ?`,
    );
    const ftsDelete = this.db.prepare(`DELETE FROM rows_fts WHERE rowid = ?`);
    const ftsInsertAt = this.db.prepare(`INSERT INTO rows_fts (rowid, ref, text) VALUES (?, ?, ?)`);
    const ftsInsert = this.db.prepare(`INSERT INTO rows_fts (ref, text) VALUES (?, ?)`);
    const mapFts = this.db.prepare(`INSERT INTO rows_fts_refs (ref, fts_rowid) VALUES (?, ?)`);
    const rowids: number[] = [];
    const insert = this.db.transaction((batch: IndexRow[]) => {
      rowids.length = 0;
      for (const r of batch) {
        const written = stmt.run(
          r.ref,
          r.kind,
          r.chatGuid,
          r.sender,
          r.ts,
          r.text,
          // Buffer.from on the underlying ArrayBuffer
          Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength),
          r.model,
          r.vec.length,
        );
        rowids.push(Number(written.lastInsertRowid));
        const mapped = ftsRowid.get(r.ref);
        if (mapped) {
          // Reuse the rowid so the mapping itself never churns. Both
          // statements are indexed by the FTS integer primary key.
          ftsDelete.run(mapped.fts_rowid);
          ftsInsertAt.run(mapped.fts_rowid, r.ref, r.text);
        } else {
          const inserted = ftsInsert.run(r.ref, r.text);
          mapFts.run(r.ref, Number(inserted.lastInsertRowid));
        }
      }
    });
    insert(rows);
    // Write-through, so a warm search sees the new rows without a reload.
    if (!this.cache && !this.filling) return;
    for (const [i, r] of rows.entries()) {
      const row = { ...r, rowid: rowids[i] ?? 0 };
      this.cache?.set(row);
      // Read again from the index if the load has already passed it by.
      if (this.filling?.table.dim === r.vec.length) this.filling.table.set(row);
    }
  }

  /** Look up one row by ref (mostly for tests). */
  get(ref: string): IndexRow | null {
    const row = this.db
      .prepare<DbRow, [string]>(
        `SELECT ref, kind, chat_guid, sender, ts, text, vec, model, dim FROM rows WHERE ref = ?`,
      )
      .get(ref);
    if (!row) return null;
    return rowToIndexRow(row);
  }

  /**
   * Hybrid search: cosine over the cache (vectors are unit length, so the dot
   * product is the cosine), the same filters in code that SQL would apply,
   * fused with the word search when there is a query text, optionally
   * reranked with MMR, and the best `limit` returned with their text.
   *
   * One pass over the rows in scope finds the candidates by the cache's
   * rounded vectors, and only those are scored on the exact ones, read from
   * the index: what is returned and its order are the exact vectors' doing.
   * Only a row that would be a candidate becomes an object and meets the
   * caller's own filter. A search used to build a hit for every row it
   * scored, 295,000 of them in one chat.
   */
  search(qvec: Float32Array, opts: SearchOptions): SearchHit[] {
    const cache = this.ensureCache();
    this.armCacheIdleEviction();
    const table = cache.ofWidth(qvec.length);
    if (!table) return [];
    const limit = opts.limit ?? 20;
    const minScore = opts.minScore ?? Number.NEGATIVE_INFINITY;
    // Over-fetched, so that MMR has a pool to choose from: plain ranking
    // would fill the answer with near-duplicates.
    const poolSize = Math.max(limit * 5, limit + 20, 50);

    const query = table.query(qvec);
    const inScope = scopeTest(table, opts);
    const rank = rankOf(opts);
    const admits = (slot: number) => opts.includeRow?.(hitFields(table, slot)) ?? true;
    const nearly = minScore - ROUNDING;
    const best = new BestRows(poolSize * 2);
    for (let slot = 0; slot < table.end; slot++) {
      if (table.refAt(slot) === null || !inScope(slot)) continue;
      const score = table.score(query, slot);
      if (score < nearly) continue;
      const rankScore = rank(score, table.ts(slot));
      if (best.wants(rankScore) && admits(slot)) best.add(slot, rankScore);
    }
    // A row the word search found may be under `minScore`: that is what it is
    // for, unless the caller says otherwise. It must be in scope.
    const sparse = opts.queryText
      ? (opts.sparseRefsRanked ?? this.sparseCandidates(opts.queryText))
          .map((ref) => table.slotOf(ref))
          .filter((slot) => slot >= 0 && inScope(slot))
          .filter((slot) => opts.sparseRescue !== false || table.score(query, slot) >= nearly)
          .filter(admits)
      : [];

    const vectors = this.exactVectors(table, [...best.slots, ...sparse]);
    const hit = (slot: number): SearchHit => {
      const score = dot(qvec, vectors.get(slot)!);
      const rankScore = rank(score, table.ts(slot));
      return { ...hitFields(table, slot), text: "", score, rankScore };
    };
    let pool = best.slots
      .map(hit)
      .filter((h) => h.score >= minScore)
      .sort((a, b) => b.rankScore - a.rankScore);
    if (opts.queryText) {
      const found = sparse
        .map(hit)
        .filter((h) => opts.sparseRescue !== false || h.score >= minScore);
      pool = fuseWithSparse(pool, found, limit);
    }
    pool = pool.slice(0, poolSize);

    if (opts.mmrLambda === undefined && opts.dedupThreshold === undefined) {
      return this.withText(pool.slice(0, limit));
    }
    return this.withText(
      rerankForDiversity(
        pool.map((h) => ({ hit: h, vec: vectors.get(table.slotOf(h.ref))! })),
        limit,
        opts.mmrLambda,
        opts.dedupThreshold,
      ),
    );
  }

  /** The vectors of these rows as the index has them. For a row another
   *  process has rewritten or deleted since, the cache's own. */
  private exactVectors(table: VectorTable, slots: number[]): Map<number, Float32Array> {
    const vectors = new Map<number, Float32Array>();
    const wanted = [...new Set(slots)];
    const read = this.db.query<{ vec: Buffer; dim: number }, [number, string]>(
      `SELECT vec, dim FROM rows WHERE rowid = ? AND ref = ?`,
    );
    for (const slot of wanted) {
      const row = read.get(table.rowid(slot), table.refAt(slot)!);
      vectors.set(
        slot,
        row?.dim === table.dim
          ? new Float32Array(row.vec.buffer, row.vec.byteOffset, row.dim)
          : table.vector(slot),
      );
    }
    return vectors;
  }

  /** The hits a search returns, with their text read from disk. A row
   *  another process deleted since the cache loaded it is dropped. */
  private withText(hits: SearchHit[]): SearchHit[] {
    const text = this.textsForRefs(hits.map((h) => h.ref));
    return hits.filter((h) => text.has(h.ref)).map((h) => ({ ...h, text: text.get(h.ref)! }));
  }

  /** Read just these texts without loading their vectors. */
  textsForRefs(refs: string[]): Map<string, string> {
    if (!refs.length) return new Map();
    const rows = this.db
      .prepare<{ ref: string; text: string }, string[]>(
        `SELECT ref, text FROM rows WHERE ref IN (${refs.map(() => "?").join(",")})`,
      )
      .all(...refs);
    return new Map(rows.map((r) => [r.ref, r.text]));
  }

  /** The BM25 candidates search() fuses for this text, best first. Refs only:
   *  filtering and fusion happen against the cache. */
  sparseCandidates(queryText: string): string[] {
    return this.words.best(queryText, 200);
  }

  /**
   * Every row under a ref prefix, text and vector included, so a document can
   * be re-indexed without re-embedding the chunks it already holds. A range
   * on the primary key, like `refsWithPrefix`.
   */
  rowsWithPrefix(prefix: string): IndexRow[] {
    return this.db
      .prepare<DbRow, [string, string]>(
        `SELECT ref, kind, chat_guid, sender, ts, text, vec, model, dim
           FROM rows WHERE ref >= ? AND ref < ?`,
      )
      .all(...prefixRange(prefix))
      .map(rowToIndexRow);
  }

  hasRef(ref: string): boolean {
    const row = this.db
      .prepare<{ n: number }, [string]>(`SELECT 1 AS n FROM rows WHERE ref = ? LIMIT 1`)
      .get(ref);
    return !!row;
  }

  /**
   * All refs starting with a prefix — used to prune stale chunk rows when a
   * re-chunked document shrinks, which the indexer does after every file. A
   * range on the primary key: as a `LIKE` it read every ref in the index,
   * 72 ms a file and up to 1.5 s with the disk busy (714,200 rows,
   * 2026-12-24).
   */
  refsWithPrefix(prefix: string): string[] {
    return this.db
      .prepare<{ ref: string }, [string, string]>(`SELECT ref FROM rows WHERE ref >= ? AND ref < ?`)
      .all(...prefixRange(prefix))
      .map((r) => r.ref);
  }

  /** The next refs under a prefix, in order, after one of them: for going through all in pages. */
  refsAfter(prefix: string, after: string, limit: number): string[] {
    const [from, to] = prefixRange(prefix);
    return this.db
      .prepare<{ ref: string }, [string, string, string, number]>(
        `SELECT ref FROM rows WHERE ref >= ? AND ref > ? AND ref < ? ORDER BY ref LIMIT ?`,
      )
      .all(from, after, to, limit)
      .map((r) => r.ref);
  }

  /** When a row's document was last changed, without reading its text or vector. */
  timeOf(ref: string): number | null {
    return (
      this.db.prepare<{ ts: number }, [string]>(`SELECT ts FROM rows WHERE ref = ?`).get(ref)?.ts ??
      null
    );
  }

  /**
   * Up to `limit` refs of the rows filed under these chats, or under refs that
   * begin so, and dated no later than `untilMs`. An erase asks for a slice at
   * a time. By index on both sides, so a slice costs the same in a chat of ten
   * rows and one of 275,000; the `+` keeps the date from being the index used.
   */
  refsOf(from: { chats: string[]; prefixes: string[] }, untilMs: number, limit: number): string[] {
    const refs = new Set<string>();
    const add = (where: string, ...args: string[]) => {
      if (refs.size >= limit) return;
      const rows = this.db
        .prepare<{ ref: string }, (string | number)[]>(
          `SELECT ref FROM rows WHERE ${where} AND +ts <= ? LIMIT ?`,
        )
        .all(...args, untilMs, limit - refs.size);
      for (const r of rows) refs.add(r.ref);
    };
    for (const chat of from.chats) add("chat_guid = ?", chat);
    for (const prefix of from.prefixes) add("ref >= ? AND ref < ?", ...prefixRange(prefix));
    return [...refs];
  }

  /** Delete rows (and their FTS shadows + cache entries) by ref. */
  deleteRefs(refs: string[]): void {
    if (refs.length === 0) return;
    const delRow = this.db.prepare(`DELETE FROM rows WHERE ref = ?`);
    const delFts = this.db.prepare(
      `DELETE FROM rows_fts
       WHERE rowid = (SELECT fts_rowid FROM rows_fts_refs WHERE ref = ?)`,
    );
    const delFtsRef = this.db.prepare(`DELETE FROM rows_fts_refs WHERE ref = ?`);
    const run = this.db.transaction((batch: string[]) => {
      for (const ref of batch) {
        delFts.run(ref);
        delFtsRef.run(ref);
        delRow.run(ref);
      }
    });
    run(refs);
    for (const ref of refs) {
      this.cache?.delete(ref);
      this.filling?.table.delete(ref);
    }
  }

  getWatermark(key: string): number {
    const row = this.db
      .prepare<{ value: number }, [string]>(`SELECT value FROM watermarks WHERE key = ?`)
      .get(key);
    return row?.value ?? 0;
  }

  setWatermark(key: string, value: number): void {
    this.db
      .prepare(
        `INSERT INTO watermarks (key, value, updated) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated`,
      )
      .run(key, value, Date.now());
  }

  /** String-valued watermark, for sweeps keyed on content rather than a
   *  version number (see purgeDependencyArtifacts). */
  getWatermarkString(key: string): string | null {
    return this.getString(key);
  }

  setWatermarkString(key: string, value: string): void {
    this.setString(key, value);
  }

  /** Row count (for diagnostics + the dashboard). */
  count(): number {
    const row = this.db.prepare<{ n: number }, []>(`SELECT COUNT(*) AS n FROM rows`).get();
    return row?.n ?? 0;
  }

  /** Count of rows of a specific kind. Cheap (indexed). */
  countByKind(kind: RowKind): number {
    const row = this.db
      .prepare<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM rows WHERE kind = ?`)
      .get(kind);
    return row?.n ?? 0;
  }

  /**
   * Count of distinct DOCUMENTS of a kind whose rows are chunked
   * (`<prefix>#<seq>` refs). Chunking made countByKind a chunk count;
   * coverage bars compare against file counts, so they need this.
   * (A '#' inside a file path would miscount by one — acceptable.)
   *
   * Read from the primary key alone when the kind's refs are known to sit
   * under fixed prefixes. Reading it by kind visits every row of the kind in
   * the table itself, vectors and all: 17.3 s for 320k artifact chunks on
   * 2026-11-12, synchronously on the daemon's main thread, every ten minutes
   * (1,893 times since 2026-10-29, median 15.6 s). Nothing else ran while it
   * did; on a FaceTime call that was 22 s of Edmund neither hearing nor
   * speaking. The same count over the key's index took 0.2 s.
   *
   * By December that was 3.4 s at the median and up to 13 s, in the process
   * every recall waits on (454 times in the three days to 2026-12-25), so
   * a store that has every row in memory counts them there, brought up to
   * date as for a search. As in a search, a row another process deleted is
   * still among them until the next start.
   */
  countDocsByKind(kind: RowKind): number {
    if (this.cache && this.cacheComplete) return this.ensureCache().documents(kind);
    const prefixes = REF_PREFIXES[kind];
    if (prefixes) {
      // The prefixes are a claim about how refs are written elsewhere. It is
      // checked against the kind's own chunk count (both index-only) every
      // time, so a new prefix under this kind makes the count slow again
      // rather than quietly short.
      const ranges = prefixes.map(prefixRange);
      const where = ranges.map(() => "(ref >= ? AND ref < ?)").join(" OR ");
      const args = ranges.flat();
      const chunks = this.db
        .prepare<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM rows WHERE ${where}`)
        .get(...args);
      if ((chunks?.n ?? 0) === this.countByKind(kind)) {
        const row = this.db
          .prepare<{ n: number }, string[]>(
            `SELECT COUNT(DISTINCT ${DOC_OF_REF}) AS n FROM rows WHERE ${where}`,
          )
          .get(...args);
        return row?.n ?? 0;
      }
      log.warn(
        "recall",
        "refs of this kind are not all under its known prefixes; counting by kind",
        {
          kind,
          prefixes: prefixes.join(" "),
        },
      );
    }
    const row = this.db
      .prepare<{ n: number }, [string]>(
        `SELECT COUNT(DISTINCT ${DOC_OF_REF}) AS n FROM rows WHERE kind = ?`,
      )
      .get(kind);
    return row?.n ?? 0;
  }

  /** Count of rows for a specific embedding model. */
  countForModel(model: string): number {
    const row = this.db
      .prepare<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM rows WHERE model = ?`)
      .get(model);
    return row?.n ?? 0;
  }

  /**
   * Idempotency guard for embedding-model changes. Compares the stored
   * model fingerprint (model name + dim) against the configured one.
   * On mismatch, resets the indexer watermarks to 0 so the next ticks
   * re-embed everything with the new model, and DELETES rows from other
   * models. The delete matters when the old and new model share a dim
   * (MiniLM → bge-small are both 384): dim filtering can't hide the
   * stale vectors, and mixing embedding spaces silently poisons every
   * search score. Content is never lost — every row re-embeds from its
   * source (chat.db, persona files, sandbox artifacts) as the walk
   * catches up.
   *
   * Returns true if a reset happened. Idempotent: subsequent calls
   * with the same (model, dim) are no-ops.
   */
  resetIfModelChanged(model: string, dim: number): boolean {
    const storedModel = this.getString("embed.model");
    const storedDim = this.getWatermark("embed.dim");
    if (storedModel === model && storedDim === dim) return false;
    this.setWatermark("msg.rowid", 0);
    this.setWatermark("person.mtime", 0);
    // Artifacts too — omitting this orphaned every artifact row at the
    // old dim on a model change (silently filtered out of all searches,
    // never re-embedded).
    this.setWatermark("artifact.mtime", 0);
    this.db.prepare(`DELETE FROM rows WHERE model != ?`).run(model);
    this.rebuildShadows();
    this.invalidateCache();
    this.setString("embed.model", model);
    this.setWatermark("embed.dim", dim);
    return true;
  }

  /** The embedding model recorded by resetIfModelChanged. Used by the
   *  indexer's skip-if-current guard so rows from an older model never
   *  read as "already indexed". */
  currentModel(): string | null {
    return this.getString("embed.model");
  }

  private getString(key: string): string | null {
    const row = this.db
      .prepare<{ value: string }, [string]>(`SELECT value FROM watermark_strings WHERE key = ?`)
      .get(key);
    return row?.value ?? null;
  }

  private setString(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO watermark_strings (key, value, updated) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated`,
      )
      .run(key, value, Date.now());
  }
}

/** From a prefix to past everything that begins with it: refs compare as UTF-8
 *  bytes, and the last code point is the highest of those. */
const prefixRange = (prefix: string): [string, string] => [prefix, `${prefix}\u{10ffff}`];

/** The columns the cache is made of: everything but the text. */
type CacheDbRow = Omit<DbRow, "text" | "model"> & { rowid: number };

/** A row of the index in the form the cache takes, its vector not copied. */
function tableRowOf(r: CacheDbRow): TableRow {
  return {
    ref: r.ref,
    kind: r.kind,
    chatGuid: r.chat_guid,
    sender: r.sender,
    ts: r.ts,
    vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, r.dim),
    rowid: r.rowid,
  };
}

/** A snapshot's rows, and which of its slots the index has confirmed. */
type Filling = { table: VectorTable; confirmed: Uint8Array };

type DbRow = {
  ref: string;
  kind: string;
  chat_guid: string | null;
  sender: string | null;
  ts: number;
  text: string;
  vec: Buffer;
  model: string;
  dim: number;
};

function rowToIndexRow(r: DbRow): IndexRow {
  return {
    ref: r.ref,
    kind: r.kind as RowKind,
    chatGuid: r.chat_guid,
    sender: r.sender,
    ts: r.ts,
    text: r.text,
    vec: new Float32Array(r.vec.buffer, r.vec.byteOffset, r.dim),
    model: r.model,
  };
}

/**
 * MMR + hard-dedup reranking. Given a relevance-sorted candidate pool,
 * pick `limit` hits that balance two goals:
 *
 *   - Relevance to the query (cosine score, already in `rankScore`).
 *   - Novelty vs. already-picked hits (1 − max cosine to picked).
 *
 * Combined score: `lambda * rankScore - (1 - lambda) * max_sim_to_picked`.
 * Lambda=1 → pure relevance (no diversity); lambda=0 → pure novelty.
 *
 * If `dedupThreshold` is set, any candidate whose pairwise cosine to an
 * already-picked hit exceeds the threshold is dropped entirely. This is
 * the "kill near-duplicates" knob — useful even with lambda close to 1.
 *
 * Both knobs are optional. The caller passes neither for the legacy
 * pure-cosine ranking.
 */
function rerankForDiversity(
  pool: { hit: SearchHit; vec: Float32Array }[],
  limit: number,
  lambda: number | undefined,
  dedupThreshold: number | undefined,
): SearchHit[] {
  const candidates = pool.map((c) => c.hit);
  if (candidates.length <= 1) return candidates.slice(0, limit);
  const lam = lambda === undefined ? 1 : Math.max(0, Math.min(1, lambda));
  const dedupAt = dedupThreshold ?? 1.01; // > 1 = never trips (cosine ≤ 1)
  const candVecs = pool.map((c) => c.vec);

  // MMR weighs relevance against similarity, so both must be on the same
  // scale. Similarity is cosine (0–1); relevance arrives as whatever ranked
  // the pool: an RRF score (at most ~0.033) when the query text went through
  // the sparse leg, or a cosine times recency and context boosts (up to ~4)
  // otherwise. On the RRF scale 0.3·maxSim outweighed 0.7·relevance about
  // twentyfold, so after the first pick every auto-recall leg chose the hit
  // least like the ones before it, not the next most relevant (2026-10-29).
  // Min-max over the pool keeps the ranking and puts it on 0–1.
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const c of candidates) {
    lo = Math.min(lo, c.rankScore);
    hi = Math.max(hi, c.rankScore);
  }
  const relevance = (c: SearchHit) => (hi > lo ? (c.rankScore - lo) / (hi - lo) : 1);

  const picked: SearchHit[] = [];
  const pickedVecs: Float32Array[] = [];
  const remaining = candidates.map((_, i) => i); // indices into candidates

  while (picked.length < limit && remaining.length > 0) {
    let bestIdx = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestRemainingPos = -1;

    for (let rp = 0; rp < remaining.length; rp++) {
      const i = remaining[rp]!;
      const cand = candidates[i]!;
      const candVec = candVecs[i]!;

      // Pairwise cosine to the most similar already-picked.
      let maxSim = 0;
      for (const pv of pickedVecs) {
        maxSim = Math.max(maxSim, dot(candVec, pv));
      }
      // Hard dedup: drop near-duplicates outright.
      if (maxSim >= dedupAt) {
        remaining.splice(rp, 1);
        rp--;
        continue;
      }

      const mmrScore = lam * relevance(cand) - (1 - lam) * maxSim;
      if (mmrScore > bestScore) {
        bestScore = mmrScore;
        bestIdx = i;
        bestRemainingPos = rp;
      }
    }
    if (bestIdx === -1) break;
    picked.push(candidates[bestIdx]!);
    pickedVecs.push(candVecs[bestIdx]!);
    remaining.splice(bestRemainingPos, 1);
  }
  return picked;
}

/** The highest-ranked slots seen, highest first; of two alike, the one seen
 *  first. */
class BestRows {
  readonly slots: number[] = [];
  private readonly ranks: number[] = [];
  constructor(private readonly most: number) {}

  wants(rank: number): boolean {
    return this.slots.length < this.most || rank > this.ranks[this.ranks.length - 1]!;
  }

  add(slot: number, rank: number): void {
    let at = this.ranks.length;
    while (at > 0 && this.ranks[at - 1]! < rank) at--;
    this.slots.splice(at, 0, slot);
    this.ranks.splice(at, 0, rank);
    if (this.slots.length > this.most) {
      this.slots.pop();
      this.ranks.pop();
    }
  }
}

function hitFields(table: VectorTable, slot: number) {
  const fields = table.fields(slot);
  return { ...fields, kind: fields.kind as RowKind };
}

/** What a row is ranked by: its cosine, lifted for being recent, and for
 *  being older than what the model can still see. */
function rankOf(opts: SearchOptions): (score: number, ts: number) => number {
  const halfLife = opts.recencyHalfLifeMs ?? 0;
  const recencyBoost = halfLife > 0 ? (opts.recencyBoost ?? 0) : 0;
  const cutoff = opts.contextCutoffMs ?? 0;
  const contextBoost = cutoff > 0 ? Math.max(0, opts.outsideContextBoost ?? 0) : 0;
  const now = opts.nowMs ?? Date.now();
  return (score, ts) => {
    const recency = recencyBoost ? Math.exp(-Math.max(0, now - ts) / halfLife) : 0;
    const outside = ts < cutoff ? contextBoost : 0;
    return score * (1 + recencyBoost * recency) * (1 + outside);
  };
}

/** The filters of a search that a row's columns answer (scope, kinds, sender,
 *  time), with every name looked up once. */
function scopeTest(table: VectorTable, opts: SearchOptions): (slot: number) => boolean {
  const { scope } = opts;
  const kinds = opts.rowKinds?.length
    ? new Set(opts.rowKinds.map((k) => table.kinds.idOf(k)))
    : null;
  const sender = opts.senderFilter ? table.senders.idOf(opts.senderFilter) : null;
  const since = opts.sinceMs ?? Number.NEGATIVE_INFINITY;
  const until = opts.untilMs ?? Number.POSITIVE_INFINITY;

  let inScope: (slot: number) => boolean = () => true;
  if (scope.kind === "this-chat") {
    const chats = new Set([scope.chatGuid, ...(scope.also ?? [])].map((c) => table.chats.idOf(c)));
    const own = ownProfileSlots(table, scope);
    inScope = (slot) => chats.has(table.chatId(slot)) || own.has(slot);
  } else if (scope.kind === "person") {
    const id = table.senders.idOf(scope.sender);
    inScope = (slot) => table.senderId(slot) === id;
  } else if (scope.kind === "kind") {
    const id = table.kinds.idOf(scope.rowKind);
    inScope = (slot) => table.kindId(slot) === id;
  }
  return (slot) => {
    if (!inScope(slot)) return false;
    if (kinds && !kinds.has(table.kindId(slot))) return false;
    if (sender !== null && table.senderId(slot) !== sender) return false;
    const ts = table.ts(slot);
    return ts >= since && ts < until;
  };
}

/** This conversation's own profile chunks that are filed under no chat, or
 *  under an older text-message group's bare id. */
function ownProfileSlots(
  table: VectorTable,
  scope: Extract<SearchScope, { kind: "this-chat" }>,
): Set<number> {
  const slots = new Set<number>();
  for (const ref of scope.ownProfileRefs ?? []) {
    const slot = table.slotOf(ref);
    if (slot < 0) continue;
    const { kind, chatGuid } = table.fields(slot);
    const sameGroup =
      ref.startsWith("group:") &&
      chatGuid?.startsWith("CH") &&
      scope.chatGuid === `sms:${chatGuid}`;
    if (kind === "person-file" && (chatGuid === null || sameGroup)) slots.add(slot);
  }
  return slots;
}

/** Reciprocal Rank Fusion constant (Cormack et al. 2009 default). */
const RRF_K = 60;

/**
 * Fuse the dense ranking with the sparse (BM25) one via RRF.
 *
 * Each leg contributes 1/(RRF_K + rank) per ref; refs on both legs sum.
 * rankScore on the fused hits becomes the RRF score; the raw cosine stays in
 * `score` for floors/labels downstream.
 */
function fuseWithSparse(dense: SearchHit[], sparse: SearchHit[], limit: number): SearchHit[] {
  const legDepth = Math.max(limit * 5, 50);
  const fused = new Map<string, SearchHit>();
  for (const leg of [dense, sparse]) {
    for (const [i, hit] of leg.slice(0, legDepth).entries()) {
      const before = fused.get(hit.ref)?.rankScore ?? 0;
      fused.set(hit.ref, { ...hit, rankScore: before + 1 / (RRF_K + i + 1) });
    }
  }
  return [...fused.values()].sort((a, b) => b.rankScore - a.rankScore);
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
  return sum;
}

/** Normalize a vector in-place to unit length. */
export function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] = v[i]! / n;
  return v;
}

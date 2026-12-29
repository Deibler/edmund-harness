/**
 * Unit tests for the semantic-recall vector store and the hash-based
 * test embedder. Exercises cosine ranking, scope filters, watermark
 * round-trip, and dim guard.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { readVectorSnapshot, writeVectorSnapshot } from "../src/memory/vector-snapshot.ts";
import { type IndexRow, VectorStore, normalize } from "../src/memory/vector-store.ts";
import { VectorTable } from "../src/memory/vector-table.ts";

function tempStore(): { store: VectorStore; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "recall-test-"));
  const path = join(dir, "db", "recall.sqlite");
  const store = new VectorStore(path);
  return {
    store,
    path,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function embed(text: string, dim = 64): Promise<Float32Array> {
  const r = await new HashEmbedProvider("hash", dim).embed([text]);
  return r.vectors[0]!;
}

function row(
  ref: string,
  text: string,
  vec: Float32Array,
  overrides: Partial<IndexRow> = {},
): IndexRow {
  return {
    ref,
    kind: "message",
    chatGuid: "chatA",
    sender: "alice",
    ts: Date.now(),
    text,
    vec,
    model: "hash",
    ...overrides,
  };
}

describe("VectorStore basics", () => {
  test("upsert + get round-trip", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = await embed("hello world");
      store.upsert([row("msg:1", "hello world", v)]);
      expect(store.hasRef("msg:1")).toBe(true);
      const fetched = store.get("msg:1");
      expect(fetched?.text).toBe("hello world");
      expect(fetched?.vec.length).toBe(64);
    } finally {
      cleanup();
    }
  });

  test("upsert replaces on same ref", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = await embed("v1");
      store.upsert([row("msg:1", "v1", v)]);
      store.upsert([row("msg:1", "v2", v)]);
      expect(store.get("msg:1")?.text).toBe("v2");
      expect(store.count()).toBe(1);
    } finally {
      cleanup();
    }
  });

  test("FTS shadow replaces and deletes by ref", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = await embed("stable dense vector");
      const zero = new Float32Array(v.length);
      const sparse = (queryText: string) =>
        store.search(zero, {
          scope: { kind: "global" },
          queryText,
          // Exclude the zero-cosine dense leg so only FTS can admit a hit.
          minScore: 1,
        });

      store.upsert([row("msg:fts", "legacyzephyr token", v)]);
      expect(sparse("legacyzephyr").map((h) => h.ref)).toEqual(["msg:fts"]);

      store.upsert([row("msg:fts", "freshquokka token", v)]);
      expect(sparse("legacyzephyr")).toEqual([]);
      expect(sparse("freshquokka").map((h) => h.ref)).toEqual(["msg:fts"]);

      store.deleteRefs(["msg:fts"]);
      expect(sparse("freshquokka")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("an FTS rebuild also repairs a same-sized stale rowid map", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-test-"));
    const path = join(dir, "db", "recall.sqlite");
    let store: VectorStore | null = new VectorStore(path);
    try {
      const v = await embed("stable dense vector");
      store.upsert([row("msg:one", "one oldtoken", v), row("msg:two", "two staytoken", v)]);
      store.close();
      store = null;

      const raw = new Database(path);
      raw.exec(`UPDATE rows_fts_refs SET fts_rowid = fts_rowid + 1000`);
      raw.exec(`DELETE FROM rows_fts WHERE rowid = (SELECT MIN(rowid) FROM rows_fts)`);
      raw.close();

      store = new VectorStore(path, undefined, { repair: true });
      store.upsert([row("msg:one", "one newtoken", v)]);

      const verify = new Database(path, { readonly: true });
      const mapped = verify
        .prepare<{ n: number }, []>(
          `SELECT COUNT(*) AS n
           FROM rows_fts_refs AS map
           JOIN rows_fts AS fts
             ON fts.rowid = map.fts_rowid AND fts.ref = map.ref`,
        )
        .get()?.n;
      const ftsCount = verify
        .prepare<{ n: number }, []>(`SELECT COUNT(*) AS n FROM rows_fts`)
        .get()?.n;
      verify.close();
      expect(mapped).toBe(2);
      expect(ftsCount).toBe(2);
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Map entries whose FTS row holds a different ref (or no row at all). */
  function misfiled(path: string): number {
    const db = new Database(path, { readonly: true });
    const n =
      db
        .prepare<{ n: number }, []>(
          `SELECT COUNT(*) AS n FROM rows_fts_refs AS map
             LEFT JOIN rows_fts AS fts ON fts.rowid = map.fts_rowid
            WHERE fts.ref IS NOT map.ref`,
        )
        .get()?.n ?? 0;
    db.close();
    return n;
  }

  test("a store opened without repair leaves a drifted shadow for the daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-test-"));
    const path = join(dir, "db", "recall.sqlite");
    try {
      const v = await embed("stable dense vector");
      const first = new VectorStore(path);
      first.upsert([row("msg:one", "one", v), row("msg:two", "two", v), row("msg:three", "3", v)]);
      first.close();
      const raw = new Database(path);
      raw.exec("DELETE FROM rows_fts_refs WHERE ref != 'msg:one'");
      raw.close();

      // An MCP server or background job: must not rebuild on open.
      new VectorStore(path).close();
      const peek = new Database(path, { readonly: true });
      const mapped = peek
        .prepare<{ n: number }, []>("SELECT COUNT(*) AS n FROM rows_fts_refs")
        .get()?.n;
      peek.close();
      expect(mapped).toBe(1);

      // The daemon at boot: rebuilds.
      new VectorStore(path, undefined, { repair: true }).close();
      const after = new Database(path, { readonly: true });
      const counts = after
        .prepare<{ r: number; f: number; m: number }, []>(
          `SELECT (SELECT COUNT(*) FROM rows) AS r, (SELECT COUNT(*) FROM rows_fts) AS f,
                  (SELECT COUNT(*) FROM rows_fts_refs) AS m`,
        )
        .get();
      after.close();
      expect(counts).toEqual({ r: 3, f: 3, m: 3 });
      expect(misfiled(path)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("repair catches a same-sized map pointing at the wrong documents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-test-"));
    const path = join(dir, "db", "recall.sqlite");
    try {
      const v = await embed("stable dense vector");
      const first = new VectorStore(path);
      first.upsert([row("msg:one", "one alphatoken", v), row("msg:two", "two betatoken", v)]);
      first.close();
      // Swap the two map entries: every count still agrees.
      const raw = new Database(path);
      raw.exec(`UPDATE rows_fts_refs SET fts_rowid = -fts_rowid`);
      raw.exec(
        `UPDATE rows_fts_refs SET fts_rowid = (SELECT MAX(rowid) FROM rows_fts) + 1 + fts_rowid`,
      );
      raw.close();
      expect(misfiled(path)).toBe(2);

      const store = new VectorStore(path, undefined, { repair: true });
      // An update to msg:one must replace msg:one's text, not msg:two's.
      store.upsert([row("msg:one", "one gammatoken", v)]);
      const zero = new Float32Array(v.length);
      const sparse = (q: string) =>
        store
          .search(zero, { scope: { kind: "global" }, queryText: q, minScore: 1 })
          .map((h) => h.ref);
      expect(sparse("betatoken")).toEqual(["msg:two"]);
      expect(sparse("alphatoken")).toEqual([]);
      expect(sparse("gammatoken")).toEqual(["msg:one"]);
      store.close();
      expect(misfiled(path)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The check runs before the daemon answers anyone. Counting the FTS table
  // and checking every map entry walked the text: 37 s of every start on the
  // live index (2026-11-26).
  test("a map misfiled throughout is still caught in an index too large to check whole", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-test-"));
    const path = join(dir, "db", "recall.sqlite");
    try {
      const v = await embed("stable dense vector");
      const first = new VectorStore(path);
      const many: IndexRow[] = [];
      for (let i = 0; i < 1_500; i++) many.push(row(`msg:${i}`, `note ${i} token${i}`, v));
      first.upsert(many);
      first.close();
      // Every entry moved along by one, as a rebuild interleaved with writes
      // leaves it: the counts still agree.
      const raw = new Database(path);
      raw.exec("UPDATE rows_fts_refs SET fts_rowid = -fts_rowid");
      raw.exec(
        `UPDATE rows_fts_refs SET fts_rowid = CASE WHEN -fts_rowid = (SELECT MAX(rowid) FROM rows_fts)
                                                   THEN 1 ELSE -fts_rowid + 1 END`,
      );
      raw.close();
      expect(misfiled(path)).toBe(1_500);
      new VectorStore(path, undefined, { repair: true }).close();
      expect(misfiled(path)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the daemon's check runs in a process of its own, and still repairs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-test-"));
    const path = join(dir, "db", "recall.sqlite");
    try {
      const v = await embed("stable dense vector");
      const first = new VectorStore(path);
      first.upsert([row("msg:one", "one", v), row("msg:two", "two", v), row("msg:three", "3", v)]);
      first.close();

      // Sound: nothing to do, and the answer says so.
      const sound = new VectorStore(path);
      expect((await sound.repairShadowOffThread()).drift).toBeNull();
      sound.close();

      const raw = new Database(path);
      raw.exec("DELETE FROM rows_fts_refs WHERE ref != 'msg:one'");
      raw.close();
      // The daemon opens without checking, as it now does at boot: still wrong.
      const store = new VectorStore(path);
      const peek = () => {
        const db = new Database(path, { readonly: true });
        const n = db.prepare<{ n: number }, []>("SELECT COUNT(*) AS n FROM rows_fts_refs").get()?.n;
        db.close();
        return n;
      };
      expect(peek()).toBe(1);
      const { drift } = await store.repairShadowOffThread();
      expect(drift).toEqual({ rows: 3, fts: 3, mapped: 1, misfiled: 0 });
      expect(peek()).toBe(3);
      expect(misfiled(path)).toBe(0);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a check that cannot be run is an error, not a clean answer", async () => {
    const { store, cleanup } = tempStore();
    try {
      const missing = new URL("./fixtures/no-such-shadow-check.ts", import.meta.url);
      await expect(store.repairShadowOffThread(missing)).rejects.toThrow(/exit/);
    } finally {
      cleanup();
    }
  }, 30_000);

  test("the recall process does not hold its thread for the check either", () => {
    const wire = readFileSync(join(import.meta.dir, "../src/boot/recall-index.ts"), "utf8");
    expect(wire).not.toMatch(/repair:\s*true/);
    expect(wire).toContain(".repairShadowOffThread()");
  });

  test("the check reads the FTS table's size, never the table", () => {
    const source = readFileSync(join(import.meta.dir, "../src/memory/vector-store.ts"), "utf8");
    const check = source.slice(source.indexOf("private shadowDrift()"));
    const body = check.slice(0, check.indexOf("\n  }\n"));
    expect(body).toContain("FROM rows_fts_docsize");
    expect(body).not.toMatch(/COUNT\(\*\) AS n FROM rows_fts"/);
    expect(body).toContain("map.fts_rowid % ? = 0");
  });

  test("watermark round-trip", () => {
    const { store, cleanup } = tempStore();
    try {
      expect(store.getWatermark("msg.rowid")).toBe(0);
      store.setWatermark("msg.rowid", 12345);
      expect(store.getWatermark("msg.rowid")).toBe(12345);
      store.setWatermark("msg.rowid", 99999);
      expect(store.getWatermark("msg.rowid")).toBe(99999);
    } finally {
      cleanup();
    }
  });
});

describe("VectorStore.search", () => {
  test("ranks by cosine similarity", async () => {
    const { store, cleanup } = tempStore();
    try {
      const docs = [
        ["msg:1", "the patio restaurant downtown was great"],
        ["msg:2", "weather is nice today"],
        ["msg:3", "we tried that restaurant with the patio last week"],
        ["msg:4", "I love hiking on weekends"],
      ] as const;
      const rows: IndexRow[] = [];
      for (const [ref, text] of docs) {
        const v = normalize(await embed(text));
        rows.push(row(ref, text, v));
      }
      store.upsert(rows);

      const q = normalize(await embed("which restaurant had the patio"));
      const hits = store.search(q, { scope: { kind: "global" }, limit: 4 });
      expect(hits.length).toBeGreaterThan(0);
      // The two restaurant-patio docs should rank above hiking/weather.
      const topRefs = hits
        .slice(0, 2)
        .map((h) => h.ref)
        .sort();
      expect(topRefs).toEqual(["msg:1", "msg:3"]);
    } finally {
      cleanup();
    }
  });

  test("this-chat scope filters by chat_guid", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = normalize(await embed("hello"));
      store.upsert([
        row("msg:a", "hello", v, { chatGuid: "chatA" }),
        row("msg:b", "hello", v, { chatGuid: "chatB" }),
      ]);
      const hits = store.search(v, {
        scope: { kind: "this-chat", chatGuid: "chatA" },
        limit: 10,
      });
      expect(hits.map((h) => h.ref)).toEqual(["msg:a"]);
    } finally {
      cleanup();
    }
  });

  test("person scope filters by sender", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = normalize(await embed("hello"));
      store.upsert([
        row("msg:a", "hello", v, { sender: "alice" }),
        row("msg:b", "hello", v, { sender: "bob" }),
      ]);
      const hits = store.search(v, {
        scope: { kind: "person", sender: "alice" },
        limit: 10,
      });
      expect(hits.map((h) => h.ref)).toEqual(["msg:a"]);
    } finally {
      cleanup();
    }
  });

  test("kind scope filters by row kind", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = normalize(await embed("hello"));
      store.upsert([
        row("msg:a", "hello", v, { kind: "message" }),
        row("person:a", "hello", v, {
          kind: "person-file",
          chatGuid: null,
          sender: null,
        }),
      ]);
      const hits = store.search(v, {
        scope: { kind: "kind", rowKind: "person-file" },
        limit: 10,
      });
      expect(hits.map((h) => h.ref)).toEqual(["person:a"]);
    } finally {
      cleanup();
    }
  });

  test("sinceMs filter excludes older rows", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = normalize(await embed("hello"));
      const now = Date.now();
      store.upsert([
        row("msg:old", "hello", v, { ts: now - 86400000 }),
        row("msg:new", "hello", v, { ts: now }),
      ]);
      const hits = store.search(v, {
        scope: { kind: "global" },
        sinceMs: now - 60_000,
      });
      expect(hits.map((h) => h.ref)).toEqual(["msg:new"]);
    } finally {
      cleanup();
    }
  });

  test("dim mismatch rows are excluded", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v64 = normalize(await embed("hello", 64));
      const v32 = normalize(await embed("hello", 32));
      store.upsert([row("msg:64", "hello", v64)]);
      store.upsert([row("msg:32", "hello", v32)]);
      const hits = store.search(v64, { scope: { kind: "global" } });
      expect(hits.map((h) => h.ref)).toEqual(["msg:64"]);
    } finally {
      cleanup();
    }
  });

  test("minScore filters weak matches", async () => {
    const { store, cleanup } = tempStore();
    try {
      const a = normalize(await embed("apples and oranges"));
      const b = normalize(await embed("totally unrelated bicycle pedal"));
      store.upsert([row("msg:a", "apples and oranges", a)]);
      store.upsert([row("msg:b", "bicycle pedal", b)]);
      const q = normalize(await embed("apples and oranges"));
      const hits = store.search(q, {
        scope: { kind: "global" },
        minScore: 0.99,
      });
      expect(hits.length).toBe(1);
      expect(hits[0]!.ref).toBe("msg:a");
    } finally {
      cleanup();
    }
  });
});

describe("the search cache", () => {
  // Holding every row's text cost 1.6 GB for the live index (0.7 GB
  // without), and a cold load blocked the daemon for up to 31 s.
  const cacheOf = (store: VectorStore) =>
    (store as unknown as { cache: Map<string, Record<string, unknown>> | null }).cache;
  const twelve = async (store: VectorStore) => {
    for (let i = 0; i < 12; i++) {
      store.upsert([row(`msg:${i}`, `note ${i} about the garden`, await embed(`note ${i}`))]);
    }
  };

  test("holds no row text, and the hits still carry theirs", async () => {
    const { store, cleanup } = tempStore();
    try {
      await twelve(store);
      const hits = store.search(await embed("note 3"), { scope: { kind: "global" }, limit: 3 });
      expect(hits[0]?.ref).toBe("msg:3");
      expect(hits[0]?.text).toBe("note 3 about the garden");
      for (const r of cacheOf(store)!.values()) expect("text" in r).toBe(false);
      // Rows a write-through added hold none either.
      store.upsert([row("msg:new", "a later note", await embed("a later note"))]);
      expect("text" in cacheOf(store)!.get("msg:new")!).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a hit whose row another process deleted is dropped, not returned blank", async () => {
    const { store, path, cleanup } = tempStore();
    try {
      await twelve(store);
      store.search(await embed("note 3"), { scope: { kind: "global" }, limit: 1 });
      const other = new Database(path);
      other.exec("DELETE FROM rows WHERE ref = 'msg:3'");
      other.close();
      const hits = store.search(await embed("note 3"), { scope: { kind: "global" }, limit: 12 });
      expect(hits.map((h) => h.ref)).not.toContain("msg:3");
      expect(hits.every((h) => h.text.length > 0)).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("warms a slice at a time, yielding between slices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-warm-"));
    const path = join(dir, "db", "recall.sqlite");
    const writer = new VectorStore(path);
    await twelve(writer);
    writer.close();
    const store = new VectorStore(path, 0);
    try {
      const warming = store.warmCache(5);
      // The first slice ran before the first yield; the rest has not.
      expect(cacheOf(store)!.size).toBe(5);
      await warming;
      expect(cacheOf(store)!.size).toBe(12);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a search part-way through a warm-up sees every row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-warm-"));
    const path = join(dir, "db", "recall.sqlite");
    const writer = new VectorStore(path);
    await twelve(writer);
    writer.close();
    const store = new VectorStore(path, 0);
    try {
      const warming = store.warmCache(5);
      const hits = store.search(await embed("note 11"), { scope: { kind: "global" }, limit: 1 });
      expect(hits[0]?.ref).toBe("msg:11");
      await warming;
      expect(cacheOf(store)!.size).toBe(12);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the recall process keeps its cache and warms it as it starts", () => {
    const wire = readFileSync(join(import.meta.dir, "../src/boot/recall-index.ts"), "utf8");
    expect(wire).toMatch(/new VectorStore\(\s*resolve\([^)]+\),\s*0,\s*\{/);
    expect(wire).toContain(".warmCache()");
  });
});

describe("waiting for a load in progress", () => {
  const twelve = async (store: VectorStore) => {
    for (let i = 0; i < 12; i++) {
      store.upsert([row(`msg:${i}`, `note ${i} about the garden`, await embed(`note ${i}`))]);
    }
  };

  test("answers at once when nothing is loading, and waits when something is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-warm-"));
    const path = join(dir, "db", "recall.sqlite");
    const writer = new VectorStore(path);
    await twelve(writer);
    writer.close();
    const store = new VectorStore(path, 0);
    try {
      expect(await store.whenWarm(0)).toBe(true);
      const warming = store.warmCache(5);
      // Part-way: the wait runs out first.
      expect(await store.whenWarm(0)).toBe(false);
      expect(await store.whenWarm(5_000)).toBe(true);
      await warming;
      expect(await store.whenWarm(0)).toBe(true);
      // A second call while one is running is the same load, not another.
      const again = new VectorStore(path, 0);
      expect(again.warmCache(5)).toBe(again.warmCache(5));
      again.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the cache snapshot", () => {
  type Cached = { ref: string; rowid: number; ts: number; vec: Float32Array; kind: string };
  const cacheOf = (store: VectorStore) =>
    (store as unknown as { cache: Map<string, Cached> | null }).cache!;
  /** The cache as comparable text: every ref with its rowid, time and vector. */
  const picture = (store: VectorStore) =>
    [...cacheOf(store).values()]
      .map((r) => `${r.ref}|${r.rowid}|${r.ts}|${r.kind}|${[...r.vec.slice(0, 4)].join(",")}`)
      .sort();
  const untilWritten = async (file: string) => {
    for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 5));
    expect(existsSync(file)).toBe(true);
  };
  async function indexOf(n: number): Promise<{ dir: string; path: string; snap: string }> {
    const dir = mkdtempSync(join(tmpdir(), "recall-snap-"));
    const path = join(dir, "db", "recall.sqlite");
    const snap = join(dir, "recall", "vectors.snapshot");
    const writer = new VectorStore(path);
    const rows: IndexRow[] = [];
    for (let i = 0; i < n; i++) {
      rows.push(
        row(`msg:${i}`, `note ${i} about the garden`, await embed(`note ${i}`), {
          ts: 1_000 + i,
          chatGuid: i % 3 === 0 ? null : "chatA",
          sender: i % 5 === 0 ? null : "alice",
          kind: i % 7 === 0 ? "artifact" : "message",
        }),
      );
    }
    writer.upsert(rows);
    writer.close();
    return { dir, path, snap };
  }
  /** Load from the index and leave a snapshot behind. */
  async function leaveSnapshot(path: string, snap: string): Promise<void> {
    const daemon = new VectorStore(path, 0, { snapshot: { path: snap, write: true } });
    await daemon.warmCache();
    expect(daemon.lastWarm?.source).toBe("index");
    await untilWritten(snap);
    daemon.close();
  }
  const fromIndex = async (path: string) => {
    const plain = new VectorStore(path, 0);
    await plain.warmCache();
    const seen = picture(plain);
    plain.close();
    return seen;
  };
  /** What a search answers, as a store that read the index itself answers it. */
  const answers = async (store: VectorStore, query: string) =>
    store
      .search(await embed(query), { scope: { kind: "global" }, limit: 5 })
      .map((h) => `${h.ref}|${h.text}|${h.score.toFixed(6)}`);
  const answersFromIndex = async (path: string, query: string) => {
    const plain = new VectorStore(path, 0);
    const found = await answers(plain, query);
    plain.close();
    return found;
  };

  test("a file round-trips every field and vector", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-snap-"));
    try {
      const file = join(dir, "x", "vectors.snapshot");
      const rows = [
        {
          ref: "msg:é1",
          kind: "message",
          chatGuid: "chat;-;+1555",
          sender: null,
          ts: 5.5,
          rowid: 9,
          vec: await embed("one"),
        },
        {
          ref: "artifact:/a/b.md#0",
          kind: "artifact",
          chatGuid: null,
          sender: "me",
          ts: 7,
          rowid: 12,
          vec: await embed("two"),
        },
        // Deleted before the file was written: an empty slot is not a row.
        {
          ref: "msg:gone",
          kind: "message",
          chatGuid: null,
          sender: null,
          ts: 1,
          rowid: 3,
          vec: await embed("gone"),
        },
      ];
      const table = new VectorTable(64);
      for (const r of rows) table.set(r);
      table.delete("msg:gone");
      const wrote = await writeVectorSnapshot(file, table, { maxRowid: 12, createdAtMs: 1_000 });
      expect(wrote.rows).toBe(2);
      expect(statSync(file).size).toBe(wrote.bytes);
      const read = await readVectorSnapshot(file);
      if (!read.ok) throw new Error(read.reason);
      expect(read.maxRowid).toBe(12);
      expect(read.createdAtMs).toBe(1_000);
      const plain = (t: VectorTable) =>
        ["msg:é1", "artifact:/a/b.md#0"].map((ref) => {
          const slot = t.slotOf(ref);
          return { ...t.fields(slot), rowid: t.rowid(slot), vec: [...t.vector(slot)] };
        });
      expect(plain(read.table)).toEqual(plain(table));
      expect(plain(read.table)[0]).toMatchObject({
        chatGuid: "chat;-;+1555",
        sender: null,
        ts: 5.5,
      });
      expect(read.table.size).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the next start loads the snapshot and holds exactly what the index does", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      const next = new VectorStore(path, 0, { snapshot: { path: snap, write: true } });
      await next.warmCache();
      expect(next.lastWarm).toMatchObject({ source: "snapshot", rows: 40, fetched: 0, dropped: 0 });
      expect(picture(next)).toEqual(await fromIndex(path));
      const found = await answers(next, "note 17");
      expect(found).toHaveLength(5);
      expect(found).toEqual(await answersFromIndex(path, "note 17"));
      next.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rows rewritten, removed and added since the snapshot are the index's, not the file's", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      const other = new VectorStore(path);
      // Rewritten with another vector and time; removed; added; and the
      // newest row removed and another written, which takes its rowid.
      other.upsert([
        row("msg:5", "note 5 rewritten", await embed("something else"), { ts: 9_999 }),
      ]);
      other.deleteRefs(["msg:6", "msg:7"]);
      other.upsert([row("msg:new", "a later note", await embed("a later note"), { ts: 8_888 })]);
      other.deleteRefs(["msg:new"]);
      other.upsert([row("msg:newer", "the latest note", await embed("the latest note"))]);
      other.close();

      const next = new VectorStore(path, 0, { snapshot: { path: snap } });
      await next.warmCache();
      expect(next.lastWarm).toMatchObject({ source: "snapshot", rows: 39, dropped: 3 });
      expect(picture(next)).toEqual(await fromIndex(path));
      expect(cacheOf(next).has("msg:6")).toBe(false);
      expect(cacheOf(next).get("msg:5")!.ts).toBe(9_999);
      next.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a row rewritten in place, below the snapshot's high-water mark, is fetched", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      // As no code here writes, but a file must not be trusted over it: the
      // same ref moved to a rowid the snapshot never saw, under its mark.
      const raw = new Database(path);
      raw.exec("UPDATE rows SET rowid = 20000 WHERE ref = 'msg:39'");
      raw.exec("UPDATE rows SET rowid = 40, ts = 4242 WHERE ref = 'msg:3'");
      raw.close();
      const next = new VectorStore(path, 0, { snapshot: { path: snap } });
      await next.warmCache();
      expect(next.lastWarm?.source).toBe("snapshot");
      expect(picture(next)).toEqual(await fromIndex(path));
      expect(cacheOf(next).get("msg:3")!.ts).toBe(4242);
      next.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a damaged, cut, old or foreign snapshot is not used", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      const good = readFileSync(snap);
      const loadWith = async (bytes: Uint8Array | null, maxAgeMs?: number) => {
        if (bytes) writeFileSync(snap, bytes);
        const store = new VectorStore(path, 0, { snapshot: { path: snap, maxAgeMs } });
        await store.warmCache();
        const warm = store.lastWarm!;
        expect(picture(store)).toEqual(await fromIndex(path));
        store.close();
        return warm;
      };
      // One bit of one vector.
      const flipped = new Uint8Array(good);
      flipped[200] = flipped[200]! ^ 1;
      expect(await loadWith(flipped)).toMatchObject({
        source: "index",
        snapshotSkipped: "its vectors do not match their checksum",
      });
      // One byte of a ref.
      const renamed = new Uint8Array(good);
      renamed[renamed.length - 3] = renamed[renamed.length - 3]! ^ 1;
      expect(await loadWith(renamed)).toMatchObject({
        source: "index",
        snapshotSkipped: "its fields do not match their checksum",
      });
      expect(await loadWith(good.subarray(0, good.length - 10))).toMatchObject({
        source: "index",
        snapshotSkipped: "cut short",
      });
      expect(
        await loadWith(new TextEncoder().encode("not a snapshot at all ".repeat(20))),
      ).toMatchObject({ source: "index", snapshotSkipped: "not a snapshot" });
      // As version 1 wrote it: 32-bit vectors under the same name.
      const older = new Uint8Array(good);
      older[4] = 1;
      expect(await loadWith(older)).toMatchObject({
        source: "index",
        snapshotSkipped: "another format version",
      });
      expect(await loadWith(good, -1)).toMatchObject({
        source: "index",
        snapshotSkipped: "too old",
      });
      // And the good one, to show the same loader does use a file it can.
      expect(await loadWith(good)).toMatchObject({ source: "snapshot" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a snapshot of another index is read past, and the index loaded", async () => {
    const a = await indexOf(40);
    const b = await indexOf(40);
    try {
      await leaveSnapshot(a.path, a.snap);
      // Same refs, other rowids: as after the rows were all rewritten.
      const raw = new Database(b.path);
      raw.exec("UPDATE rows SET rowid = rowid + 1000");
      raw.exec("UPDATE rows SET rowid = rowid - 990");
      raw.close();
      const store = new VectorStore(b.path, 0, { snapshot: { path: a.snap } });
      await store.warmCache();
      expect(picture(store)).toEqual(await fromIndex(b.path));
      store.close();
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
      rmSync(b.dir, { recursive: true, force: true });
    }
  });

  test("only a store told to write replaces the file, and only when it has gone stale", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      const stamp = new Date(Date.now() - 3_600_000);
      utimesSync(snap, stamp, stamp);
      const written = () => statSync(snap).mtimeMs;
      const before = written();

      // A session's search tool: reads it, and never writes even with none.
      const reader = new VectorStore(path, 0, { snapshot: { path: snap } });
      await reader.warmCache();
      reader.close();
      // The daemon again, with nothing changed: the file still serves.
      const daemon = new VectorStore(path, 0, { snapshot: { path: snap, write: true } });
      await daemon.warmCache();
      await new Promise((r) => setTimeout(r, 30));
      daemon.close();
      expect(written()).toBe(before);

      rmSync(snap);
      const readerAlone = new VectorStore(path, 0, { snapshot: { path: snap } });
      await readerAlone.warmCache();
      await new Promise((r) => setTimeout(r, 30));
      readerAlone.close();
      expect(existsSync(snap)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a search that will not wait for the snapshot still sees every row", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      const store = new VectorStore(path, 0, { snapshot: { path: snap } });
      const warming = store.warmCache();
      const found = await answers(store, "note 31");
      expect(found).toEqual(await answersFromIndex(path, "note 31"));
      expect(cacheOf(store).size).toBe(40);
      await warming;
      expect(picture(store)).toEqual(await fromIndex(path));
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("what this process writes while the snapshot loads is kept", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      const store = new VectorStore(path, 0, { snapshot: { path: snap } });
      const warming = store.warmCache();
      store.upsert([row("msg:8", "note 8 said again", await embed("said again"), { ts: 7_777 })]);
      store.deleteRefs(["msg:9"]);
      await warming;
      expect(cacheOf(store).get("msg:8")!.ts).toBe(7_777);
      expect(cacheOf(store).has("msg:9")).toBe(false);
      expect(picture(store)).toEqual(await fromIndex(path));
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a row added into a freed place while the snapshot loads is kept, and nothing deleted returns", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      await leaveSnapshot(path, snap);
      const store = new VectorStore(path, 0, { snapshot: { path: snap, sliceRefs: 5 } });
      const warming = store.warmCache();
      // Until the file is read and its rows are being held against the index.
      const filling = () => (store as unknown as { filling: unknown }).filling;
      for (let i = 0; i < 500 && !filling(); i++) await new Promise((r) => setTimeout(r, 0));
      const caught = filling() !== null;
      store.deleteRefs(["msg:9", "msg:12"]);
      store.upsert([row("msg:late", "said just now", await embed("said just now"), { ts: 9_000 })]);
      await warming;
      expect(caught).toBe(true);
      // Kept as the file's load, not made good by reading the index whole.
      expect(store.lastWarm?.source).toBe("snapshot");
      expect(cacheOf(store).get("msg:late")!.ts).toBe(9_000);
      expect(cacheOf(store).has("msg:9")).toBe(false);
      expect(picture(store)).toEqual(await fromIndex(path));
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a snapshot is written again when it is a day old, long before it is too old", async () => {
    const { dir, path, snap } = await indexOf(20);
    const DAY = 86_400_000;
    const madeAt = async () => {
      const read = await readVectorSnapshot(snap);
      return read.ok ? read.createdAtMs : null;
    };
    const aged = async (days: number) => {
      const read = await readVectorSnapshot(snap);
      if (!read.ok) throw new Error(read.reason);
      const createdAtMs = Date.now() - days * DAY;
      await writeVectorSnapshot(snap, read.table, { maxRowid: read.maxRowid, createdAtMs });
      return createdAtMs;
    };
    const until = async (ok: () => Promise<boolean>) => {
      for (let i = 0; i < 200 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
      return ok();
    };
    const holder = async () => {
      const store = new VectorStore(path, 0, { snapshot: { path: snap, write: true } });
      await store.warmCache();
      expect(store.lastWarm?.source).toBe("snapshot");
      return store;
    };
    try {
      await leaveSnapshot(path, snap);
      // At a start.
      const old = await aged(3);
      const first = await holder();
      expect(await until(async () => ((await madeAt()) ?? 0) > old + DAY)).toBe(true);
      first.close();
      // A recent one is left alone, until it is a day old under one process.
      const recent = await aged(0.5);
      const second = await holder();
      second.keepSnapshotFresh();
      await new Promise((r) => setTimeout(r, 50));
      expect(await madeAt()).toBe(recent);
      second.keepSnapshotFresh(recent + DAY);
      expect(await until(async () => ((await madeAt()) ?? 0) > recent)).toBe(true);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the snapshot is written while the index goes on changing", async () => {
    const { dir, path, snap } = await indexOf(40);
    try {
      const daemon = new VectorStore(path, 0, { snapshot: { path: snap, write: true } });
      await daemon.warmCache();
      daemon.deleteRefs(["msg:1", "msg:39"]);
      daemon.upsert([row("msg:40", "the latest", await embed("the latest"))]);
      await untilWritten(snap);
      daemon.close();
      const next = new VectorStore(path, 0, { snapshot: { path: snap } });
      await next.warmCache();
      expect(next.lastWarm?.source).toBe("snapshot");
      expect(picture(next)).toEqual(await fromIndex(path));
      next.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the recall process writes the snapshot and a session's search tool reads it", () => {
    const wire = readFileSync(join(import.meta.dir, "../src/boot/recall-index.ts"), "utf8");
    expect(wire).toMatch(/snapshot: \{ path: recallSnapshotPath\([^)]+\), write: true \}/);
    const tool = readFileSync(join(import.meta.dir, "../src/mcp/tools/semantic-recall.ts"), "utf8");
    expect(tool).toMatch(/snapshot: \{ path: recallSnapshotPath\([^)]+\) \}/);
    expect(tool.indexOf("await store.warmCache()")).toBeGreaterThan(0);
    expect(tool.indexOf("await store.warmCache()")).toBeLessThan(tool.indexOf("store.search(qvec"));
  });
});

describe("finding rows by the start of their ref", () => {
  test("takes the prefix as written, and every character after it", async () => {
    const { store, cleanup } = tempStore();
    try {
      const v = await embed("x");
      const refs = [
        "artifact:a_b%c#0",
        "artifact:a_b%c#1",
        "artifact:a_b%c\u{1f600}",
        "artifact:aXbYc#0",
      ];
      store.upsert(
        [...refs, "Artifact:a_b%c#0", "artifact:a_b%d#0"].map((ref) => row(ref, "x", v)),
      );
      expect(store.refsWithPrefix("artifact:a_b%c").sort()).toEqual(refs.slice(0, 3).sort());
      expect(store.rowsWithPrefix("artifact:a_b%c")).toHaveLength(3);
      expect(store.refsWithPrefix("artifact:z")).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("no query matches refs with LIKE, which reads all 700,000 of them", () => {
    const source = readFileSync(join(import.meta.dir, "../src/memory/vector-store.ts"), "utf8");
    expect(source).not.toMatch(/WHERE ref LIKE/);
  });
});

describe("HashEmbedProvider", () => {
  test("returns unit vectors of requested dim", async () => {
    const p = new HashEmbedProvider("h", 32);
    const r = await p.embed(["hello world"]);
    expect(r.dim).toBe(32);
    expect(r.vectors[0]!.length).toBe(32);
    let n = 0;
    for (const x of r.vectors[0]!) n += x * x;
    expect(Math.sqrt(n)).toBeCloseTo(1, 5);
  });

  test("similar strings score higher than dissimilar", async () => {
    const p = new HashEmbedProvider("h", 64);
    const r = await p.embed([
      "let's go hiking saturday",
      "want to hike on saturday",
      "the price of tea in china",
    ]);
    const [a, b, c] = r.vectors;
    const dot = (u: Float32Array, v: Float32Array) => {
      let s = 0;
      for (let i = 0; i < u.length; i++) s += u[i]! * v[i]!;
      return s;
    };
    expect(dot(a!, b!)).toBeGreaterThan(dot(a!, c!));
  });
});

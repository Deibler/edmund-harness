/**
 * The search cache holds rounded vectors. What a search returns, and in what
 * order, is still what the exact ones say.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type IndexRow,
  type RowKind,
  type SearchOptions,
  VectorStore,
  normalize,
} from "../src/memory/vector-store.ts";
import { VectorCache, VectorTable } from "../src/memory/vector-table.ts";

const DIM = 64;
function random(seed: number): () => number {
  let x = seed;
  return () => {
    x = (Math.imul(x, 1_103_515_245) + 12_345) & 0x7fffffff;
    return x / 0x7fffffff;
  };
}
/** Unit vectors close together, with one large number in each, as a sentence
 *  model's are: the hard case for rounding. */
function vectors(n: number, next: () => number): Float32Array[] {
  const shared = Float32Array.from({ length: DIM }, () => next() - 0.5);
  shared[9] = 4;
  return Array.from({ length: n }, () => normalize(shared.map((x) => x + (next() - 0.5) * 0.9)));
}
const cosine = (a: Float32Array, b: Float32Array) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
const row = (ref: string, vec: Float32Array, more: Partial<IndexRow> = {}): IndexRow => ({
  ref,
  kind: "message",
  chatGuid: "chatA",
  sender: "alice",
  ts: 1_000,
  text: `text of ${ref}`,
  vec,
  model: "m",
  ...more,
});

describe("a table of rows", () => {
  const at = (ref: string, vec: Float32Array, rowid = 1) => ({
    ref,
    kind: "message",
    chatGuid: null,
    sender: null,
    ts: 5,
    rowid,
    vec,
  });

  test("a deleted row is gone, its slot is used again, and the count is right", () => {
    const [a, b, c] = vectors(3, random(1));
    const table = new VectorTable(DIM);
    table.set(at("a", a!));
    const slot = table.set(at("b", b!));
    expect(table.delete("b")).toBe(true);
    expect(table.delete("b")).toBe(false);
    expect([table.size, table.slotOf("b"), table.refAt(slot)]).toEqual([1, -1, null]);
    expect(table.set(at("c", c!, 7))).toBe(slot);
    expect([table.size, table.end, table.rowid(slot)]).toEqual([2, 2, 7]);
  });

  test("a score is close to the exact cosine, whatever the width", () => {
    const next = random(2);
    for (const dim of [1, 3, 8, 65]) {
      const table = new VectorTable(dim);
      const some = () => normalize(Float32Array.from({ length: dim }, () => next() - 0.5));
      for (let i = 0; i < 50; i++) {
        const [q, v] = [some(), some()];
        const slot = table.set(at("r", v));
        expect(Math.abs(table.score(table.query(q), slot) - cosine(q, v))).toBeLessThan(0.02);
      }
    }
  });

  test("an empty vector is a score of nothing, not of NaN", () => {
    const table = new VectorTable(DIM);
    const slot = table.set(at("zero", new Float32Array(DIM)));
    expect(table.score(table.query(vectors(1, random(3))[0]!), slot)).toBe(0);
    expect(table.score(table.query(new Float32Array(DIM)), slot)).toBe(0);
  });

  test("a row rewritten at another width is in one table, not two", () => {
    const cache = new VectorCache();
    cache.set(at("a", new Float32Array(8).fill(1)));
    cache.set(at("a", new Float32Array(4).fill(1)));
    expect([cache.size, cache.ofWidth(8)!.size, cache.ofWidth(4)!.size]).toEqual([1, 0, 1]);
    cache.delete("a");
    expect(cache.has("a")).toBe(false);
  });
});

describe("a search over rounded vectors", () => {
  // What a search is defined to give, worked out the long way from the exact
  // vectors: every row in scope scored, ranked, and the pool reranked.
  function longWay(rows: IndexRow[], q: Float32Array, opts: SearchOptions): [string, number][] {
    const limit = opts.limit!;
    const pool = rows
      .filter((r) => opts.scope.kind !== "this-chat" || r.chatGuid === opts.scope.chatGuid)
      .filter((r) => !opts.rowKinds || opts.rowKinds.includes(r.kind))
      .filter((r) => r.ts >= (opts.sinceMs ?? 0) && r.ts < (opts.untilMs ?? 1e15))
      .filter((r) => opts.includeRow?.(r) ?? true)
      .map((r) => {
        const score = cosine(q, r.vec);
        const recency = opts.recencyBoost
          ? Math.exp(-(opts.nowMs! - r.ts) / opts.recencyHalfLifeMs!) * opts.recencyBoost
          : 0;
        const outside = r.ts < (opts.contextCutoffMs ?? 0) ? opts.outsideContextBoost! : 0;
        return { r, score, rank: score * (1 + recency) * (1 + outside) };
      })
      .filter((h) => h.score >= (opts.minScore ?? -1))
      .sort((a, b) => b.rank - a.rank)
      .slice(0, Math.max(limit * 5, limit + 20, 50));
    if (opts.mmrLambda === undefined) return pool.slice(0, limit).map((h) => [h.r.ref, h.score]);
    const [lo, hi] = [Math.min(...pool.map((h) => h.rank)), Math.max(...pool.map((h) => h.rank))];
    const picked: typeof pool = [];
    let left = pool;
    while (picked.length < limit && left.length > 0) {
      const near = (h: (typeof pool)[number]) =>
        Math.max(0, ...picked.map((p) => cosine(p.r.vec, h.r.vec)));
      left = left.filter((h) => near(h) < opts.dedupThreshold!);
      const value = (h: (typeof pool)[number]) =>
        opts.mmrLambda! * (hi > lo ? (h.rank - lo) / (hi - lo) : 1) -
        (1 - opts.mmrLambda!) * near(h);
      const best = left.reduce<(typeof pool)[number] | null>(
        (b, h) => (b && value(b) >= value(h) ? b : h),
        null,
      );
      if (!best) break;
      picked.push(best);
      left = left.filter((h) => h !== best);
    }
    return picked.map((h) => [h.r.ref, h.score]);
  }

  const dir = mkdtempSync(join(tmpdir(), "vector-table-"));
  const next = random(11);
  const kinds: RowKind[] = ["message", "artifact", "person-file"];
  const rows = vectors(3_000, next).map((vec, i) =>
    row(`r:${i}`, vec, {
      ts: 1_000 + Math.floor(next() * 100_000),
      chatGuid: ["chatA", "chatB", null][i % 3]!,
      kind: kinds[Math.floor(next() * 3)]!,
    }),
  );
  const store = new VectorStore(join(dir, "r.sqlite"), 0);
  store.upsert(rows);
  const queries = vectors(12, next);
  const same = (opts: SearchOptions) => {
    let compared = 0;
    for (const q of queries) {
      const found = store.search(q, opts).map((h) => [h.ref, h.score]);
      const want = longWay(rows, q, opts);
      expect(found.map(([ref]) => ref)).toEqual(want.map(([ref]) => ref));
      found.forEach(([, score], i) => expect(score as number).toBeCloseTo(want[i]![1], 6));
      compared += want.length;
    }
    expect(compared).toBeGreaterThan(queries.length);
  };

  test("the best rows, in order, with their exact scores", () => {
    same({ scope: { kind: "global" }, limit: 20 });
    same({ scope: { kind: "this-chat", chatGuid: "chatA" }, limit: 5 });
  });

  test("a floor falls where the exact score puts it", () => {
    // In the thick of the scores, where rounding would let some across.
    const all = rows.map((r) => cosine(queries[0]!, r.vec)).sort((a, b) => b - a);
    for (const at of [10, 30, 60]) {
      same({ scope: { kind: "global" }, limit: 100, minScore: all[at]! + 1e-7 });
    }
  });

  test("ranked by time, filtered and reranked", () => {
    same({
      scope: { kind: "this-chat", chatGuid: "chatB" },
      limit: 10,
      rowKinds: ["message", "artifact"],
      sinceMs: 20_000,
      untilMs: 90_000,
      nowMs: 101_000,
      recencyHalfLifeMs: 30_000,
      recencyBoost: 0.5,
      contextCutoffMs: 40_000,
      outsideContextBoost: 0.3,
      mmrLambda: 0.7,
      dedupThreshold: 0.995,
      includeRow: (r) => !r.ref.endsWith("7"),
    });
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

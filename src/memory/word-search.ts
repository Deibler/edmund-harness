/**
 * The word half of hybrid search: the refs whose text best matches a message
 * by BM25, best first, from the FTS5 shadow of the index.
 *
 * FTS5 scores every row that has any of the words, and one common word is in
 * hundreds of thousands: a typical message matched 500,000 of 734,000 rows
 * and took 0.44 s, 80% of the whole recall (2026-12-25). Nearly all of that
 * goes to rows that hold only common words and were never going to be in the
 * first 200. So the rare words are searched first. The 200th best score they
 * give is a floor, and a word can add no more to a row than its weight
 * allows, so the words that together cannot reach the floor cannot put a row
 * on the list by themselves. Only rows with one of the other words are
 * scored, on every word.
 *
 * The list is the same one, in the same order, as asking for every word at
 * once; `tests/word-search.test.ts` holds it to that.
 */
import type { Database } from "bun:sqlite";

/** Words of a message that are looked up. */
const MOST_WORDS = 12;
/** Rows the first look may score. */
const FIRST_LOOK_ROWS = 20_000;
/** FTS5's bm25() has k1 = 1.2: however often a word is in a row, it adds at
 *  most k1 + 1 times the word's weight. */
const MOST_OF_A_WEIGHT = 2.2;
/** FTS5 gives a word in over half the rows this weight. */
const LEAST_WEIGHT = 1e-6;
/** How long a word's count is kept. It decides what may be skipped, never a
 *  score, and `SLACK` covers what the index gains meanwhile. */
const COUNT_KEPT_MS = 10 * 60_000;
const SLACK = 0.98;

const anyOf = (words: string[]) => words.map((w) => `"${w}"`).join(" OR ");

export class WordSearch {
  private counts = new Map<string, number>();
  private countedAt = 0;

  constructor(private readonly db: Database) {}

  /** The query is built from bare word tokens, quoted, so a message can never
   *  inject FTS5 syntax. */
  best(text: string, limit: number): string[] {
    const words = [
      ...new Set((text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []).slice(0, MOST_WORDS)),
    ];
    if (words.length === 0) return [];
    try {
      return this.refsOf(this.rank(words, limit));
    } catch {
      // A pathological token slipping past the sanitizer must degrade to
      // dense-only, not break search.
      return [];
    }
  }

  private rank(words: string[], limit: number): number[] {
    this.forgetOldCounts();
    const rows = this.countOf("");
    const byRarity = words
      .map((word) => ({ word, count: this.countOf(word) }))
      .filter((w) => w.count > 0)
      .sort((a, b) => a.count - b.count)
      .map((w) => ({
        ...w,
        most:
          MOST_OF_A_WEIGHT *
          Math.max(LEAST_WEIGHT, Math.log((rows - w.count + 0.5) / (w.count + 0.5))),
      }));
    if (byRarity.length === 0) return [];
    const all = byRarity.map((w) => w.word);

    let first = 1;
    let scored = byRarity[0]!.count;
    while (first < all.length && scored + byRarity[first]!.count <= FIRST_LOOK_ROWS) {
      scored += byRarity[first++]!.count;
    }
    const look = this.top(all.slice(0, first), limit);
    if (first === all.length) return look.map((r) => r.id);
    const floor = look.length === limit ? -look[limit - 1]!.score * SLACK : 0;

    let needed = all.length;
    let skipped = 0;
    while (needed > 1 && skipped + byRarity[needed - 1]!.most < floor) {
      skipped += byRarity[--needed]!.most;
    }
    if (needed === all.length) return this.top(all, limit).map((r) => r.id);
    return this.topAmong(all.slice(0, needed), all, limit);
  }

  private top(words: string[], limit: number): { id: number; score: number }[] {
    return this.db
      .query<{ id: number; score: number }, [string, number]>(
        `SELECT rowid AS id, bm25(rows_fts) AS score FROM rows_fts
          WHERE rows_fts MATCH ? ORDER BY bm25(rows_fts) LIMIT ?`,
      )
      .all(anyOf(words), limit);
  }

  /** The best rows on every word, among those with one of `needed`. FTS5
   *  cannot say "scored but not required", so the second query requires the
   *  needed words and names them again beside the rest, which counts them
   *  twice, and the first query's score is taken off once. Both walk the same
   *  rows in the same order. */
  private topAmong(needed: string[], all: string[], limit: number): number[] {
    const scores = this.db.query(
      `SELECT rowid, bm25(rows_fts) FROM rows_fts WHERE rows_fts MATCH ?`,
    );
    const once = scores.values(anyOf(needed)) as [number, number][];
    const twice = scores.values(`(${anyOf(needed)}) AND (${anyOf(all)})`) as [number, number][];
    if (once.length !== twice.length) return this.top(all, limit).map((r) => r.id);
    const total = Float64Array.from(twice, ([, score], i) => score - once[i]![1]);
    return Array.from(once, (_, i) => i)
      .sort((a, b) => total[a]! - total[b]! || a - b)
      .slice(0, limit)
      .map((i) => once[i]![0]);
  }

  /** How many rows have a word; the empty word is every row. */
  private countOf(word: string): number {
    let n = this.counts.get(word);
    if (n === undefined) {
      const row = word
        ? this.db
            .query<{ n: number }, [string]>(
              `SELECT COUNT(*) AS n FROM rows_fts WHERE rows_fts MATCH ?`,
            )
            .get(`"${word}"`)
        : this.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM rows_fts_docsize`).get();
      n = row?.n ?? 0;
      this.counts.set(word, n);
    }
    return n;
  }

  private forgetOldCounts(): void {
    if (Date.now() - this.countedAt < COUNT_KEPT_MS) return;
    this.counts.clear();
    this.countedAt = Date.now();
  }

  private refsOf(ids: number[]): string[] {
    const ref = this.db.query<{ ref: string }, [number]>(
      `SELECT ref FROM rows_fts WHERE rowid = ?`,
    );
    return ids.flatMap((id) => ref.get(id)?.ref ?? []);
  }
}

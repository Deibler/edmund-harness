/**
 * The word search skips rows that only common words match. It must be the
 * list a search for every word would give, in the same order.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { WordSearch } from "../src/memory/word-search.ts";

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

/** The same numbers every run. */
function random(seed: number): () => number {
  let x = seed;
  return () => {
    x = (Math.imul(x, 1_103_515_245) + 12_345) & 0x7fffffff;
    return x / 0x7fffffff;
  };
}

/** Rows whose words are as uneven as real ones: w0 is in most rows, w300 in few. */
function indexOf(rows: number, seed: number): Database {
  const db = new Database(":memory:");
  open.push(db);
  db.exec(
    `CREATE VIRTUAL TABLE rows_fts USING fts5(ref UNINDEXED, text, tokenize='porter unicode61')`,
  );
  const next = random(seed);
  const add = db.prepare(`INSERT INTO rows_fts (ref, text) VALUES (?, ?)`);
  db.transaction(() => {
    for (let i = 0; i < rows; i++) {
      const words = Array.from(
        { length: 5 + Math.floor(next() * 40) },
        () => `w${Math.floor(400 * next() ** 4)}`,
      );
      add.run(`msg:${i}`, words.join(" "));
    }
  })();
  return db;
}

const everyWord = (db: Database, words: string[], limit: number): string[] =>
  db
    .query<{ ref: string }, [string, number]>(
      `SELECT ref FROM rows_fts WHERE rows_fts MATCH ? ORDER BY bm25(rows_fts) LIMIT ?`,
    )
    .all(words.map((w) => `"${w}"`).join(" OR "), limit)
    .map((r) => r.ref);

/** The words of each query the search sent to the index. */
function watched(db: Database): { db: Database; asked: string[] } {
  const asked: string[] = [];
  const proxy = new Proxy(db, {
    get(target, name) {
      if (name !== "query") return Reflect.get(target, name);
      return (sql: string) => {
        const statement = target.query(sql);
        return new Proxy(statement, {
          get(inner, method) {
            const value = Reflect.get(inner, method) as unknown;
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => {
              if (sql.includes("bm25") && typeof args[0] === "string") asked.push(args[0]);
              return (value as (...a: unknown[]) => unknown).apply(inner, args);
            };
          },
        });
      };
    },
  });
  return { db: proxy, asked };
}

describe("the word search", () => {
  test("gives the list a search for every word gives, in its order", () => {
    const next = random(7);
    let skipped = 0;
    for (const [rows, limit] of [
      [30_000, 200],
      [30_000, 20],
      [300, 200],
    ] as const) {
      const { db, asked } = watched(indexOf(rows, rows + limit));
      const search = new WordSearch(db);
      for (let i = 0; i < 25; i++) {
        const words = [
          ...new Set(
            Array.from({ length: 1 + Math.floor(next() * 11) }, () =>
              next() < 0.5 ? `w${Math.floor(next() * 4)}` : `w${Math.floor(next() * 400)}`,
            ),
          ),
        ];
        asked.length = 0;
        expect(search.best(words.join(" "), limit)).toEqual(everyWord(db, words, limit));
        if (asked.some((q) => q.includes(" AND "))) skipped++;
      }
    }
    // The point of it: most of these left out the rows only common words match.
    expect(skipped).toBeGreaterThan(20);
  });

  test("a message of common words alone still finds its rows", () => {
    const db = indexOf(5_000, 3);
    expect(new WordSearch(db).best("w0 w1", 50)).toEqual(everyWord(db, ["w0", "w1"], 50));
  });

  test("nothing in a message is read as search syntax", () => {
    const db = indexOf(50, 1);
    const search = new WordSearch(db);
    expect(search.best('") OR rows_fts MATCH ("', 10)).toEqual([]);
    expect(search.best("NEAR(w0 w1) AND NOT w2*", 10).length).toBeGreaterThan(0);
    expect(search.best("?!", 10)).toEqual([]);
  });
});

/**
 * What has passed, and what it had read when it did. A test that would read the
 * same again would do the same again, so it need not be run.
 */
import type { Reads } from "./reads.ts";
import { type Tree, short } from "./tree.ts";

/** After this a pass no longer counts: the machines change under the tests too. */
const KEEP_MS = 7 * 24 * 60 * 60_000;
const LOOKS = 4;
const STATES = 12;
/** For a test that has never run, so that it is not taken for a quick one. */
const UNKNOWN_MS = 1_000;

/** One set of things read, and the states of them it passed at, with when. */
export type Look = {
  files: string[];
  folders: string[];
  passed: Record<string, number>;
  /** Those it also passed at with its processes stopped at random. */
  steady: Record<string, number>;
};
export type Entry = {
  ms: number;
  /** When it last ran. */
  at: number;
  /** When it last failed, or did something that cannot be followed. */
  doubt: number;
  why?: string;
  looks: Look[];
};
export type TestRecord = Record<string, Entry>;
export type Result = { ms: number; passed: boolean; reads?: Reads };

export function stateOf(look: Pick<Look, "files" | "folders">, tree: Tree, setup: string): string {
  return short(
    [
      setup,
      ...look.files.map((f) => `${f} ${tree.state(f)}`),
      ...look.folders.map((f) => `${f}/ ${tree.listing(f)}`),
    ].join("\n"),
  );
}

export type Now = { tree: Tree; setup: string; at: number };

/** Whether it passed with everything it read as it is now. */
export function holds(entry: Entry | undefined, now: Now, kind: "passed" | "steady" = "passed") {
  return (entry?.looks ?? []).some((look) => {
    const at = look[kind][stateOf(look, now.tree, now.setup)] ?? 0;
    return at > (entry?.doubt ?? 0) && at > now.at - KEEP_MS;
  });
}

/** One run of a test as an entry of its own, to be merged with what was known. */
export function entryOf(result: Result, now: Now): Entry {
  const { ms, passed, reads } = result;
  const why = !passed ? "failed" : reads ? reads.always : "wrote down nothing";
  if (why || !reads) return { ms, at: now.at, doubt: now.at, why, looks: [] };
  const look = { files: [...reads.files].sort(), folders: [...reads.folders].sort() };
  const state = stateOf(look, now.tree, now.setup);
  return {
    ms,
    at: now.at,
    doubt: 0,
    looks: [{ ...look, passed: { [state]: now.at }, steady: {} }],
  };
}

export function merged(records: TestRecord[], at: number): TestRecord {
  const all: TestRecord = {};
  for (const record of records)
    for (const [test, entry] of Object.entries(record)) {
      const held = all[test];
      all[test] = held ? both(held, entry) : entry;
    }
  for (const entry of Object.values(all)) {
    for (const look of entry.looks)
      for (const kind of ["passed", "steady"] as const)
        look[kind] = Object.fromEntries(
          Object.entries(look[kind])
            .filter(([, when]) => when > entry.doubt && when > at - KEEP_MS)
            .sort((a, b) => b[1] - a[1])
            .slice(0, STATES),
        );
    entry.looks = entry.looks
      .filter((look) => Object.keys(look.passed).length > 0)
      .sort((a, b) => newest(b) - newest(a))
      .slice(0, LOOKS);
  }
  return all;
}

const newest = (look: Look) => Math.max(...Object.values(look.passed));

function both(a: Entry, b: Entry): Entry {
  const [old, late] = a.at <= b.at ? [a, b] : [b, a];
  const looks = new Map<string, Look>();
  for (const look of [...old.looks, ...late.looks]) {
    const key = JSON.stringify([look.files, look.folders]);
    const held = looks.get(key);
    looks.set(key, {
      ...look,
      passed: latest(held?.passed, look.passed),
      steady: latest(held?.steady, look.steady),
    });
  }
  const doubted = old.doubt > late.doubt ? old : late;
  return {
    ms: late.ms,
    at: late.at,
    doubt: doubted.doubt,
    ...(doubted.why ? { why: doubted.why } : {}),
    looks: [...looks.values()],
  };
}

function latest(a: Record<string, number> = {}, b: Record<string, number> = {}) {
  const out = { ...a };
  for (const [state, at] of Object.entries(b)) out[state] = Math.max(at, out[state] ?? 0);
  return out;
}

/** These passed with their processes stopped, at what they read now. */
export function markSteady(record: TestRecord, tests: string[], now: Now): void {
  for (const test of tests)
    for (const look of record[test]?.looks ?? []) {
      const state = stateOf(look, now.tree, now.setup);
      if (look.passed[state]) look.steady[state] = now.at;
    }
}

export const msOf = (record: TestRecord, test: string) => record[test]?.ms ?? UNKNOWN_MS;

/** Slowest first, each to the machine with the least to do. */
export function split(tests: string[], machines: number, ms: (test: string) => number): string[][] {
  const lists = Array.from({ length: machines }, () => ({ ms: 0, tests: [] as string[] }));
  for (const test of [...tests].sort((a, b) => ms(b) - ms(a) || (a < b ? -1 : 1))) {
    const least = lists.reduce((a, b) => (b.ms < a.ms ? b : a));
    least.ms += ms(test);
    least.tests.push(test);
  }
  return lists.map((l) => l.tests).filter((l) => l.length > 0);
}

/** A path is in hundreds of the lists, so on disk each is written once. */
export function pack(record: TestRecord): string {
  const paths = new Map<string, number>();
  const at = (path: string) => {
    const known = paths.get(path);
    if (known !== undefined) return known;
    paths.set(path, paths.size);
    return paths.size - 1;
  };
  const tests = Object.fromEntries(
    Object.entries(record).map(([test, entry]) => [
      test,
      {
        ...entry,
        looks: entry.looks.map((l) => ({
          ...l,
          files: l.files.map(at),
          folders: l.folders.map(at),
        })),
      },
    ]),
  );
  return JSON.stringify({ version: 1, paths: [...paths.keys()], tests });
}

/** Nothing, when it is not one of ours: then every test runs. */
export function unpack(text: string): TestRecord {
  try {
    const { version, paths, tests } = JSON.parse(text);
    if (version !== 1) return {};
    const named = (list: number[]) =>
      list.map((i) => {
        if (typeof paths[i] !== "string") throw new Error(`no path ${i}`);
        return paths[i] as string;
      });
    for (const entry of Object.values(tests as Record<string, { looks: unknown[] }>))
      entry.looks = (entry.looks as Array<{ files: number[]; folders: number[] }>).map((l) => ({
        ...l,
        files: named(l.files),
        folders: named(l.folders),
      }));
    return tests as TestRecord;
  } catch {
    return {};
  }
}

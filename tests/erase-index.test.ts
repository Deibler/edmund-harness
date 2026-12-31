/** Erasing one person from the search index, while the daemon searches it and adds to it. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type IndexedAs,
  emptyIndex,
  eraseFromIndex,
  indexedAs,
  takeLateRows,
} from "../dashboard/server/services/eraseIndex.ts";
import { type IndexRow, VectorStore } from "../src/memory/vector-store.ts";
import { ChatWorld, dmOf, keyOf } from "./helpers/chat-world.ts";
import { until } from "./helpers/wait.ts";

const ALFA = "+15550100042";
/** The same number and one digit more, so everything named after it begins the same. */
const BRAVO = "+155501000421";
const GROUP = "any;+;chat900";

let world: ChatWorld;
let index: VectorStore;
let theirs: IndexedAs;
beforeEach(() => {
  world = new ChatWorld({} as never);
  world.chat(dmOf(ALFA), [ALFA]);
  world.chat(dmOf(BRAVO), [BRAVO]);
  world.chat(GROUP, [ALFA, BRAVO]);
  world.deps.config.memory_recall.index_db = "named-in-config.sqlite";
  index = new VectorStore(join(world.dataDir, "db", "named-in-config.sqlite"));
  theirs = indexedAs({ ...world.deps, sessionKey: keyOf(ALFA), notes: "15550100042.md" });
});
afterEach(() => {
  index.close();
  world.close();
});

const vec = () => new Float32Array([1, 0, 0]);
const row = (ref: string, over: Partial<IndexRow> = {}): IndexRow => ({
  ref,
  kind: "message",
  chatGuid: null,
  sender: null,
  ts: 1000,
  text: `words of ${ref}`,
  vec: vec(),
  model: "m",
  ...over,
});
/** What one person has there: what was said, files they were given, and notes about them. */
const rowsOf = (handle: string, said = 1): IndexRow[] => {
  const digits = handle.slice(1);
  return [
    ...Array.from({ length: said }, (_, i) =>
      row(`msg:${digits}-${i}`, { chatGuid: dmOf(handle), text: "a lighthouse in fog" }),
    ),
    row(`artifact:sandbox/dm_${digits}/plan.md#0`, { kind: "artifact" }),
    row(`person:${digits}.md#0`, { kind: "person-file", ts: Date.now() + 9e9 }),
    row(`person:archive/${digits}.md#0`, { kind: "person-file" }),
  ];
};
const inGroup = row("msg:said-in-group", { chatGuid: GROUP, sender: ALFA });
const refs = (store = index) => store.refsWithPrefix("").sort();
const search = (store: VectorStore) =>
  store
    .search(vec(), { scope: { kind: "global" }, limit: 50, queryText: "lighthouse" })
    .map((h) => h.ref);

test("only their own chat is theirs: never a group they are in, and never nothing", () => {
  expect(theirs.chats).toEqual([dmOf(ALFA)]);
  expect(theirs.prefixes.every((p) => p.length > "person:".length)).toBe(true);
  const unknown = indexedAs({ ...world.deps, sessionKey: keyOf("+15550100999"), notes: null });
  expect(unknown.chats).toEqual([dmOf("+15550100999")]);
});

test("all of theirs goes from the index the config names, and all of the others' stays", async () => {
  const others = [...rowsOf(BRAVO), inGroup];
  index.upsert([...rowsOf(ALFA, 250), ...others]);
  // From the path as the daemon gets it; and it says how many.
  const said = await eraseFromIndex(world.deps.config, world.deps.chatDb, theirs);
  expect(said).toBe("253 search-index entries");
  expect(refs()).toEqual(others.map((r) => r.ref).sort());
  expect(index.sparseCandidates("lighthouse")).toEqual(["msg:155501000421-0"]);
});

test("it takes a slice at a time and lets others in between", async () => {
  index.upsert(rowsOf(ALFA, 250));
  const slices: number[] = [];
  const took = spyOn(VectorStore.prototype, "deleteRefs");
  let turns = 0;
  const other = setInterval(() => {
    turns++;
    index.upsert([row(`msg:other-${turns}`, { chatGuid: dmOf(BRAVO) })]);
  }, 1);
  try {
    await emptyIndex(index, theirs, Number.MAX_SAFE_INTEGER);
    for (const [batch] of took.mock.calls) slices.push(batch.length);
  } finally {
    clearInterval(other);
    took.mockRestore();
  }
  expect(slices).toEqual([100, 100, 53]);
  expect(turns).toBeGreaterThan(2);
});

test("a search does not find it in the vectors the daemon holds, nor in those it saved", async () => {
  const path = join(world.dataDir, "db", "named-in-config.sqlite");
  const snapshot = { path: join(world.dataDir, "recall", "vectors.snapshot"), write: true };
  mkdirSync(join(world.dataDir, "recall"), { recursive: true });
  index.upsert([...rowsOf(ALFA, 3), ...rowsOf(BRAVO)]);
  const daemon = new VectorStore(path, 0, { snapshot });
  await daemon.warmCache();
  await until(() => existsSync(snapshot.path));
  expect(existsSync(snapshot.path)).toBe(true);
  expect(search(daemon)).toContain("msg:15550100042-0");

  await emptyIndex(index, theirs, Number.MAX_SAFE_INTEGER);
  const left = rowsOf(BRAVO)
    .map((r) => r.ref)
    .sort();
  expect(search(daemon).sort()).toEqual(left);
  daemon.close();
  const restarted = new VectorStore(path, 0, { snapshot });
  await restarted.warmCache();
  expect(restarted.lastWarm?.source).toBe("snapshot");
  expect(search(restarted).sort()).toEqual(left);
  restarted.close();
});

test("what the indexer adds just after an erase goes too, and what is said later stays", async () => {
  const erasedAtMs = Date.now();
  const late = takeLateRows(
    index,
    theirs,
    { erasedAtMs, newest: 7 },
    { everyMs: 10, atLeastMs: 0, atMostMs: 5_000 },
  );
  let over = false;
  void late.then(() => {
    over = true;
  });
  await Bun.sleep(40);
  // Its mark is behind the last message there was: it can still add one of those.
  expect(over).toBe(false);
  const said = { chatGuid: dmOf(ALFA) };
  index.upsert([
    row("msg:before", { ...said, ts: erasedAtMs - 50 }),
    row("msg:after", { ...said, ts: erasedAtMs + 50 }),
  ]);
  index.setWatermark("msg.rowid", 7);
  await late;
  expect(refs()).toEqual(["msg:after"]);
});

test("an index that is not there is said to be missing, and is not made", async () => {
  world.deps.config.memory_recall.index_db = "gone.sqlite";
  await expect(eraseFromIndex(world.deps.config, world.deps.chatDb, theirs)).rejects.toThrow(
    "no search index",
  );
  expect(existsSync(join(world.dataDir, "db", "gone.sqlite"))).toBe(false);
});

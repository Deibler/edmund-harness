/** His notes and tasks in words for the person: read, asked for once, and forgotten with the note. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { composeSettled } from "../src/persona/settled.ts";
import { PlainKeeper } from "../src/webchat/plain/keeper.ts";
import { readNotebook } from "../src/webchat/plain/notebook.ts";
import { PlainStore } from "../src/webchat/plain/store.ts";
import { type PlainItem, readPlain } from "../src/webchat/plain/words.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const KEY = "imessage:dm:+15550100001";

test("a notebook is read as its points, each with what goes on under it", () => {
  const body = [
    "# Robin",
    "## Preferences",
    "- **2026-12-01** — Short answers, `numbers` first.",
    "  - Also in calls.",
    "- Coffee, never tea.",
    "## Empty",
    "_(nothing here yet)_",
    "## Settled",
    `- **2026-12-02** — ${composeSettled("decided", "shed roof", "Ridgeline shingles.")}`,
  ].join("\n");
  const [first, second, ...rest] = readNotebook(body);
  expect(rest).toEqual([]);
  expect(first!.heading).toBe("Preferences");
  expect(first!.notes.map((n) => [n.date, n.text])).toEqual([
    ["2026-12-01", "Short answers, numbers first. Also in calls."],
    [null, "Coffee, never tea."],
  ]);
  expect(second!.notes[0]).toMatchObject({
    about: "shed roof",
    status: "decided",
    text: "Ridgeline shingles.",
  });
  // A point that changes is a new note, so its old wording does not stay on it.
  const [changed] = readNotebook(body.replace("never tea", "or tea"));
  expect(changed!.notes[0]!.key).toBe(first!.notes[0]!.key);
  expect(changed!.notes[1]!.key).not.toBe(first!.notes[1]!.key);
});

test("an answer is matched by its numbers, and nonsense is no words at all", () => {
  const items: PlainItem[] = ["a", "b"].map((key) => ({ key, kind: "note", text: key }));
  const answer = `Here: {"items":[{"n":2,"title":" The  second ","line":"It."},{"n":9,"title":"x"},{"n":1}]}`;
  expect(readPlain(answer, items)).toEqual([{ key: "b", title: "The second", line: "It." }]);
  for (const odd of ["", "sorry", "{", `{"items":3}`]) expect(readPlain(odd, items)).toEqual([]);
});

describe("the keeper", () => {
  let store: PlainStore;
  let keeper: PlainKeeper;
  let items: PlainItem[];
  let asked: number[];
  let atOnce: number;
  let leavesOut: string | null;
  let clock: number;

  const note = (n: number): PlainItem => ({ key: `k${n}`, kind: "note", text: `note ${n}` });
  beforeEach(() => {
    store = new PlainStore(new Database(":memory:"));
    items = Array.from({ length: 70 }, (_, n) => note(n));
    asked = [];
    atOnce = 0;
    leavesOut = null;
    clock = 0;
    let running = 0;
    keeper = new PlainKeeper({
      store,
      items: () => items,
      now: () => clock,
      ask: async ({ input }) => {
        atOnce = Math.max(atOnce, ++running);
        await Bun.sleep(1);
        running -= 1;
        const notes = [...input.matchAll(/^(\d+)\. NOTE\n(.*)$/gm)];
        asked.push(notes.length);
        const words = notes
          .filter(([, , text]) => text !== leavesOut)
          .map(([, n, text]) => ({ n: Number(n), title: `T ${text}`, line: "" }));
        return JSON.stringify({ items: words });
      },
    });
  });
  afterEach(() => keeper.close());

  test("words each note once, a few calls side by side", async () => {
    await keeper.catchUp(KEY);
    expect(store.of(KEY).size).toBe(70);
    expect(store.of(KEY).get("k42")).toEqual({ title: "T note 42", line: "" });
    expect([asked.length, asked.reduce((a, b) => a + b), atOnce]).toEqual([5, 70, 3]);
    await keeper.catchUp(KEY);
    expect(asked).toHaveLength(5);
  });

  test("asks for the new one only, and forgets the wording of one that is gone", async () => {
    await keeper.catchUp(KEY);
    items = [...items.slice(1), note(99)];
    await keeper.catchUp(KEY);
    expect(asked.at(-1)).toBe(1);
    expect([store.of(KEY).has("k0"), store.of(KEY).has("k99")]).toEqual([false, true]);
  });

  test("rests after an answer that left something out, instead of asking at every look", async () => {
    items = [note(1), note(2)];
    leavesOut = "note 2";
    await keeper.catchUp(KEY);
    await keeper.catchUp(KEY);
    expect(asked).toEqual([2]);
    clock += 31 * 60_000;
    await keeper.catchUp(KEY);
    expect(asked).toEqual([2, 1]);
  });
});

/**
 * Giving older notes names (`src/persona/settled-backfill.ts`): only what a
 * dated note names is kept, nothing already settled is replaced, and old
 * entries go to the archive where they are still found by name.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archivePathFor } from "../src/persona/archive.ts";
import {
  TOPIC_DAYS,
  applyBackfill,
  backfillUserPrompt,
  batchNotes,
  daysNamed,
  groundedIn,
  isTopic,
  parseBackfill,
  placeBackfill,
  readForBackfill,
  sourceNotes,
} from "../src/persona/settled-backfill.ts";
import { allSettled, matchSettled, readSettled, settleInFile } from "../src/persona/settled.ts";

const LIVE = [
  "# Sam Example",
  "",
  "## Settled",
  "",
  "- **2026-03-01** — [done] oven quote: Sent.",
  "",
  "## What I've Learned",
  "",
  "- **2026-03-02** — Asked about the harbour crane; it turned out to be the fishing quest's prop.",
  "- undated line",
  "",
  "## Open Items",
  "",
  "- **2026-03-05** — Suggested the thai place on 5th for Friday; they do not eat peanuts.",
  "",
].join("\n");
const ARCHIVE = [
  "# Sam Example — archived history",
  "",
  "## Shared History (archived 2026-02-01)",
  "- **2025-08-10** — Chose Hale as the oven supplier over Brandt, on price.",
  "",
  "## Open Items (superseded by a later conversation 2026-02-02)",
  "- **2025-08-11** — Brandt is the oven supplier.",
  "",
  "## Shared History (removed by rewrite 2026-02-03)",
  "- **2025-08-12** — Something they asked to have forgotten.",
  "",
  "## Settled (archived 2026-02-04)",
  "- **2025-07-01** — [told] newsletter name: Pitched 'Crumb'; they kept the old one.",
  "",
].join("\n");

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "backfill-"));
  path = join(dir, "15550100001.md");
  writeFileSync(path, LIVE);
  mkdirSync(join(dir, "archive"));
  writeFileSync(archivePathFor(path), ARCHIVE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the notes it reads", () => {
  test("dated notes, live and aged out, oldest first; not what was corrected, removed or settled", () => {
    const notes = sourceNotes(LIVE, ARCHIVE);
    expect(notes.map((n) => `${n.date} ${n.section}`)).toEqual([
      "2025-08-10 Shared History",
      "2026-03-02 What I've Learned",
      "2026-03-05 Open Items",
    ]);
    expect(backfillUserPrompt("x", notes)).toContain(
      "2025-08-10 [Shared History] Chose Hale as the oven supplier over Brandt, on price.",
    );
  });

  test("are handed over in runs that split no note", () => {
    const notes = Array.from({ length: 50 }, (_, i) => ({
      date: "2026-01-01",
      section: "Open Items",
      text: `note ${i} ${"x".repeat(100)}`,
    }));
    const runs = batchNotes(notes, 1_000);
    expect(runs.length).toBeGreaterThan(5);
    expect(runs.flat()).toEqual(notes);
    expect(batchNotes([], 1_000)).toEqual([]);
  });
});

describe("what a model answered", () => {
  const answer = JSON.stringify({
    settled: [
      {
        status: "ruled-out",
        about: "harbour crane",
        note: "The fishing quest's prop.",
        date: "2026-03-02",
      },
      {
        status: "told",
        about: "thai place on 5th",
        note: "Suggested; no peanuts.",
        date: "2026-03-05",
      },
      {
        status: "decided",
        about: "oven supplier",
        note: "Hale over Brandt, on price.",
        date: "2025-08-10",
      },
      {
        status: "decided",
        about: "delivery van",
        note: "Invented: no note says so.",
        date: "2026-03-02",
      },
      {
        status: "ruled-out",
        about: "harbour crane",
        note: "Right name, wrong day.",
        date: "2026-03-05",
      },
      { status: "done", about: "oven quote", note: "Settled already.", date: "2026-03-05" },
      { status: "done", about: "no date", note: "x" },
      { status: "perhaps", about: "bad status", note: "x", date: "2026-03-02" },
    ],
  });

  test("only entries a note of that date names are kept, and none replaces what is settled", () => {
    const entries = parseBackfill(`Here you go:\n${answer}`);
    expect(entries).toHaveLength(6);
    const { notes, existing } = readForBackfill(path);
    expect(existing.map((e) => e.about).sort()).toEqual(["newsletter name", "oven quote"]);
    const placed = placeBackfill(entries, notes, existing, "2026-03-10");
    expect(placed.live.map((e) => e.about)).toEqual(["harbour crane", "thai place on 5th"]);
    expect(placed.archive.map((e) => e.about)).toEqual(["oven supplier"]);
    expect(placed.ungrounded.map((e) => e.note).sort()).toEqual([
      "Invented: no note says so.",
      "Right name, wrong day.",
      "Settled already.",
    ]);
    expect(placed.duplicate).toEqual([]);
    expect(groundedIn(entries[0]!, notes)).toBe(true);
    expect(groundedIn(entries[3]!, notes)).toBe(false);
    // A note written past midnight still bears it out; one three days off does not.
    const crane = entries[0]!;
    expect(groundedIn({ ...crane, date: "2026-03-03" }, notes)).toBe(true);
    expect(groundedIn({ ...crane, date: "2026-03-01" }, notes)).toBe(true);
    expect(groundedIn({ ...crane, date: "2026-03-04" }, notes)).toBe(false);
    // The words may sit anywhere in the one note, but not across two.
    expect(groundedIn({ ...crane, about: "crane prop" }, notes)).toBe(true);
    expect(groundedIn({ ...crane, about: "crane peanuts" }, notes)).toBe(false);
    expect(groundedIn({ ...crane, about: "the" }, notes)).toBe(false);
    expect(parseBackfill("no json here")).toEqual([]);
  });

  test("of two entries under one name the later verdict is the one kept", () => {
    const notes = [
      { date: "2026-01-01", section: "Open Items", text: "Thinking about a delivery van." },
      { date: "2026-02-01", section: "Open Items", text: "Delivery van: decided against it." },
    ];
    const placed = placeBackfill(
      [
        { status: "told", about: "delivery van", note: "Raised.", date: "2026-01-01" },
        {
          status: "ruled-out",
          about: "delivery vans",
          note: "Decided against.",
          date: "2026-02-01",
        },
      ],
      notes,
      [],
      "2026-02-10",
    );
    expect(placed.live.map((e) => e.note)).toEqual(["Decided against."]);
    expect(placed.duplicate.map((e) => e.note)).toEqual(["Raised."]);
  });

  test("two names for one thing settled the same day are one entry, under the better name", () => {
    const notes = [
      {
        date: "2026-02-01",
        section: "Shared History",
        text: "Merged PR 12, the oven timer engine. Kitchen router panic was the cable; the kitchen router kernel panic is closed. Harbour lead 4 video and harbour lead 7 video were both the same prank.",
      },
      { date: "2026-02-02", section: "Shared History", text: "PR 12 again: follow-up merged." },
    ];
    const on = (about: string, date = "2026-02-01") => ({
      status: "done" as const,
      about,
      note: about,
      date,
    });
    const placed = placeBackfill(
      [
        on("PR 12 oven timer engine"),
        on("PR 12"),
        on("kitchen router cable panic"),
        on("kitchen router kernel panic"),
        on("harbour lead 4 video"),
        on("harbour lead 7 video"),
        on("PR 12 follow-up", "2026-02-02"),
      ],
      notes,
      [],
      "2026-02-10",
    );
    // The two-word name is kept of the first pair, one of the second pair,
    // both numbered leads, and the next day's entry though it shares a name.
    expect(placed.live.map((e) => e.about).sort()).toEqual([
      "PR 12",
      "PR 12 follow-up",
      "harbour lead 4 video",
      "harbour lead 7 video",
      "kitchen router cable panic",
    ]);
    expect(placed.duplicate.map((e) => e.about).sort()).toEqual([
      "PR 12 oven timer engine",
      "kitchen router kernel panic",
    ]);
  });

  test("the live file gets only what its section would keep: the newest, up to its count", () => {
    const notes = Array.from({ length: 12 }, (_, i) => ({
      date: `2026-03-${String(i + 1).padStart(2, "0")}`,
      section: "Open Items",
      text: `Closed lead number ${i}.`,
    }));
    const entries = notes.map((n, i) => ({
      status: "ruled-out" as const,
      about: `lead number ${i}`,
      note: "Closed.",
      date: n.date,
    }));
    const one = { about: "oven quote", archived: false } as never;
    const placed = placeBackfill(entries, notes, [one, one], "2026-03-20", 45, 6);
    // Room for four beside the two already live, and they are the newest four.
    expect(placed.live.map((e) => e.about)).toEqual([
      "lead number 8",
      "lead number 9",
      "lead number 10",
      "lead number 11",
    ]);
    expect(placed.archive).toHaveLength(8);
    expect(placeBackfill(entries, notes, [], "2026-03-20").live).toHaveLength(12);
  });

  test("a short name the notes use on many days is a topic, and is not written", () => {
    const notes = [
      ...Array.from({ length: 6 }, (_, i) => ({
        date: `2026-03-0${i + 1}`,
        section: "Open Items",
        text: `Checked the sky cam again, run ${i}.`,
      })),
      { date: "2026-03-06", section: "Open Items", text: "The sky cam lens heater is fixed." },
    ];
    expect(daysNamed("sky cam", notes)).toBe(6);
    expect(daysNamed("sky cam lens heater", notes)).toBe(1);
    expect(isTopic("sky cam", notes)).toBe(true);
    expect(isTopic("sky cam lens heater", notes)).toBe(false);
    // Long enough to be one thing, however often it is named.
    expect(isTopic("checked sky cam", notes)).toBe(false);
    expect(TOPIC_DAYS).toBe(5);
    const placed = placeBackfill(
      [
        { status: "done", about: "sky cam", note: "Fixed.", date: "2026-03-06" },
        { status: "done", about: "sky cam lens heater", note: "Fixed.", date: "2026-03-06" },
      ],
      notes,
      [],
      "2026-03-10",
    );
    expect(placed.topics.map((e) => e.about)).toEqual(["sky cam"]);
    expect(placed.live.map((e) => e.about)).toEqual(["sky cam lens heater"]);
  });

  test("written: recent ones live, old ones in the archive, and both found by name", () => {
    const { notes, existing } = readForBackfill(path);
    const placed = placeBackfill(parseBackfill(answer), notes, existing, "2026-03-10");
    expect(applyBackfill(path, placed)).toEqual({ live: 2, archived: 1 });
    const live = readSettled(readFileSync(path, "utf8"));
    expect(live.map((e) => `${e.date} ${e.about}`)).toEqual([
      "2026-03-01 oven quote",
      "2026-03-02 harbour crane",
      "2026-03-05 thai place on 5th",
    ]);
    const all = allSettled(path);
    expect(
      all
        .filter((e) => e.archived)
        .map((e) => e.about)
        .sort(),
    ).toEqual(["newsletter name", "oven supplier"]);
    expect(matchSettled(all, "who is our oven supplier again?").map((e) => e.note)).toEqual([
      "Hale over Brandt, on price.",
    ]);
    // A second run adds nothing.
    const again = readForBackfill(path);
    const second = placeBackfill(parseBackfill(answer), again.notes, again.existing, "2026-03-10");
    expect([second.live.length, second.archive.length]).toEqual([0, 0]);
    expect(applyBackfill(path, second)).toEqual({ live: 0, archived: 0 });
  });

  test("an entry the assistant made since the run began is left as written", () => {
    const { notes, existing } = readForBackfill(path);
    const placed = placeBackfill(parseBackfill(answer), notes, existing, "2026-03-10");
    settleInFile(
      path,
      { status: "ruled-out", about: "harbour crane", note: "My own words." },
      "2026-03-09",
    );
    applyBackfill(path, placed);
    const crane = readSettled(readFileSync(path, "utf8")).filter(
      (e) => e.about === "harbour crane",
    );
    expect(crane.map((e) => e.note)).toEqual(["My own words."]);
  });
});

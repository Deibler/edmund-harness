/**
 * What is settled in a conversation (`src/persona/settled.ts`): one line per
 * name, replaced when the verdict changes, and found again by the name.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SETTLED_DAYS,
  archivePathFor,
  archivePersonFile,
  personArchivableSections,
} from "../src/persona/archive.ts";
import { applySettled, parseOutput } from "../src/persona/maintainer.ts";
import {
  allSettled,
  composeSettled,
  matchSettled,
  parseSettledInputs,
  parseSettledLine,
  readArchivedSettled,
  readSettled,
  settleInFile,
  settledProblem,
  withSettledSection,
} from "../src/persona/settled.ts";
import { aboutKey, keyTerms, termsNeeded } from "../src/util/name-match.ts";

const FILE = [
  "# Sam Example",
  "",
  "- **Handle:** +15550100001",
  "",
  "## Operating Principles",
  "",
  "- Lead with the answer.",
  "",
  "## Who They Are",
  "",
  "- Runs a bakery.",
  "",
  "## Open Items",
  "",
  "- **2026-03-01** — owes them a quote for the oven.",
  "",
].join("\n");

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "settled-"));
  path = join(dir, "15550100001.md");
  writeFileSync(path, FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("explicit corrections address the exact revision even when the status stays the same", () => {
  const original = {
    status: "decided" as const,
    about: "venue booking",
    note: "Use the west hall.",
  };
  const { entry } = settleInFile(path, original);
  const keep = { keepSameStatus: true };
  expect(
    settleInFile(path, { ...original, note: "Book the west hall." }, undefined, keep).written,
  ).toBe(false);
  const edited = parseSettledInputs([
    { ...original, note: "Use the east hall.", replaces: entry.line },
  ]).entries[0]!;
  expect(settleInFile(path, edited, undefined, keep).written).toBe(true);
  expect(() => settleInFile(path, { ...edited, note: "Use the lobby." }, undefined, keep)).toThrow(
    "changed",
  );
  expect(allSettled(path).map((e) => e.note)).toEqual(["Use the east hall."]);
});

test("variants and numbers identify decisions while a descriptor can be left off", () => {
  for (const about of ["Plan A", "Plan D", "Orion launch phase 2"]) {
    settleInFile(path, { status: "decided", about, note: "Proceed." });
  }
  const entries = allSettled(path);
  expect(entries).toHaveLength(3);
  const names = (text: string) => matchSettled(entries, text).map((e) => e.about);
  expect(names("plan A")).toEqual(["Plan A"]);
  expect(names("we should plan a trip")).toEqual([]);
  expect(names("Orion launch phase number 2")).toEqual(["Orion launch phase 2"]);
  expect(names("a change to plan D")).toEqual(["Plan D"]);
  expect(names("Orion launch phase 3")).toEqual([]);
  expect(names("Orion launch phase 3 in 2 days")).toEqual([]);
  expect(names("Orion phase 2")).toEqual(["Orion launch phase 2"]);
});

test("possessives and articles do not become variants", () => {
  expect(keyTerms("the project’s deadline")).toEqual(["project", "deadline"]);
  expect(keyTerms("plan a trip")).toEqual(["plan", "trip"]);
  expect(aboutKey("plan a trip")).toBe(aboutKey("trip plan"));
  expect(aboutKey("plan a")).toBe(aboutKey("Plan A"));
  expect(aboutKey("Plan A launch")).not.toBe(aboutKey("Plan D launch"));
});

test("two numbered labels keep their own numbers, even in a reordered name", () => {
  const name = "Phase 2 stage 3";
  expect(aboutKey(name)).toBe(aboutKey("stage 3 phase 2"));
  expect(aboutKey(name)).not.toBe(aboutKey("phase 3 stage 2"));
  for (const about of [name, "Phase 3 stage 2"]) {
    settleInFile(path, { status: "decided", about, note: "Proceed." });
  }
  const entries = allSettled(path);
  expect(entries).toHaveLength(2);
  expect(matchSettled(entries, "stage 3 phase 2").map((e) => e.about)).toEqual([name]);
  const repeated = { ...entries[0]!, about: "Phase 2 and Phase 3" };
  expect(matchSettled([repeated], "phase 2 in 3 days")).toEqual([]);
  expect(matchSettled([repeated], repeated.about)).toEqual([repeated]);
});

const entry = (line: string) => {
  const e = parseSettledLine(line);
  if (!e) throw new Error(`not an entry: ${line}`);
  return e;
};

describe("an entry", () => {
  test("is written as a dated line with its status and name, and reads back", () => {
    const r = settleInFile(
      path,
      { status: "ruled-out", about: "harbour crane", note: "It is the fishing quest's prop." },
      "2026-03-04",
    );
    expect(r.written).toBe(true);
    expect(r.entry.line).toBe(
      "- **2026-03-04** — [ruled out] harbour crane: It is the fishing quest's prop.",
    );
    expect(readSettled(readFileSync(path, "utf8"))).toEqual([r.entry]);
    expect(r.entry).toMatchObject({ status: "ruled-out", about: "harbour crane", archived: false });
  });

  test("goes straight after the operating principles, and nothing else moves", () => {
    settleInFile(path, { status: "decided", about: "oven supplier", note: "Going with Hale." });
    const body = readFileSync(path, "utf8");
    const at = (h: string) => body.indexOf(h);
    expect(at("## Settled")).toBeGreaterThan(at("## Operating Principles"));
    expect(at("## Settled")).toBeLessThan(at("## Who They Are"));
    const without = body
      .split("\n")
      .filter((l) => !l.includes("oven supplier") && l.trim() !== "## Settled")
      .join("\n");
    expect(without.replace(/\n{2,}/g, "\n")).toBe(FILE.replace(/\n{2,}/g, "\n"));
  });

  test("a file with no principles gets the section above its first one", () => {
    const body = withSettledSection("# A\n\nintro\n\n## Who They Are\n\n- x\n");
    expect(body).toBe("# A\n\nintro\n\n## Settled\n\n## Who They Are\n\n- x\n");
    expect(withSettledSection(body)).toBe(body);
  });

  test("the last section of a file can be the settled one", () => {
    writeFileSync(path, "# A\n\n## Operating Principles\n\n- one rule\n");
    settleInFile(path, { status: "done", about: "tax form", note: "Filed." }, "2026-03-04");
    settleInFile(path, { status: "told", about: "bread price", note: "Said 6." }, "2026-03-05");
    expect(readFileSync(path, "utf8")).toBe(
      [
        "# A",
        "",
        "## Operating Principles",
        "",
        "- one rule",
        "",
        "## Settled",
        "",
        "- **2026-03-04** — [done] tax form: Filed.",
        "- **2026-03-05** — [told] bread price: Said 6.",
        "",
      ].join("\n"),
    );
  });

  test("settling a name again replaces what was said, and keeps the old line out of view", () => {
    const first = settleInFile(
      path,
      { status: "told", about: "Thai place on 5th", note: "Suggested it for Friday." },
      "2026-03-04",
    );
    const second = settleInFile(
      path,
      { status: "ruled-out", about: "the thai places on 5th", note: "They do not eat peanuts." },
      "2026-03-06",
    );
    expect(second.replaced?.line).toBe(first.entry.line);
    const live = readSettled(readFileSync(path, "utf8"));
    expect(live.map((e) => e.line)).toEqual([second.entry.line]);
    // Kept, as superseded: nothing is deleted, and it does not come back.
    const archive = readFileSync(archivePathFor(path), "utf8");
    expect(archive).toContain(first.entry.line);
    expect(readArchivedSettled(archive)).toEqual([]);
    expect(allSettled(path).map((e) => e.line)).toEqual([second.entry.line]);
  });

  test("the same entry twice is written once", () => {
    const input = { status: "done" as const, about: "oven quote", note: "Sent 4 March." };
    settleInFile(path, input, "2026-03-04");
    const again = settleInFile(path, input, "2026-03-09");
    expect(again.written).toBe(false);
    expect(again.entry.date).toBe("2026-03-04");
    expect(readSettled(readFileSync(path, "utf8"))).toHaveLength(1);
    expect(existsSync(archivePathFor(path))).toBe(false);
  });

  test("parts that would not read back are refused, with what to fix", () => {
    expect(settledProblem("harbour crane", "fine")).toBeNull();
    expect(settledProblem("", "x")).toContain("about is empty");
    expect(settledProblem("a: b", "x")).toContain("colon");
    expect(settledProblem("the", "x")).toContain("no word to match on");
    expect(settledProblem("x".repeat(61), "x")).toContain("limit 60");
    expect(settledProblem("crane", "")).toContain("note is empty");
    expect(settledProblem("crane", "a\nb")).toContain("one line");
    expect(settledProblem("crane", "y".repeat(281))).toContain("limit 280");
    expect(() => settleInFile(path, { status: "done", about: "a: b", note: "x" })).toThrow();
    expect(readFileSync(path, "utf8")).toBe(FILE);
  });

  test("every status reads back as itself", () => {
    for (const status of ["decided", "ruled-out", "told", "done"] as const) {
      const line = `- **2026-03-04** — ${composeSettled(status, "the thing", "why")}`;
      expect(entry(line).status).toBe(status);
    }
    expect(parseSettledLine("- **2026-03-04** — [maybe] the thing: why")).toBeNull();
    expect(parseSettledLine("- **2026-03-04** — an ordinary note: with a colon")).toBeNull();
  });
});

describe("entries a model wrote", () => {
  test("the sound ones are kept, the rest dropped with why", () => {
    const { entries, dropped } = parseSettledInputs([
      { status: "ruled out", about: "harbour crane", note: "A quest\nprop." },
      { status: "told", about: "the research", note: "x".repeat(300) },
      { status: "maybe", about: "oven", note: "y" },
      { status: "done", about: "the", note: "y" },
      "not an object",
      { status: "decided", about: "oven supplier", note: "Hale." },
    ]);
    expect(entries).toEqual([
      { status: "ruled-out", about: "harbour crane", note: "A quest prop." },
      { status: "decided", about: "oven supplier", note: "Hale." },
    ]);
    expect(dropped).toHaveLength(3);
    expect(parseSettledInputs(undefined)).toEqual({ entries: [], dropped: [] });
  });

  test("the maintainer's answer carries them, and an answer without any still parses", () => {
    const parsed = parseOutput(
      JSON.stringify({
        notes: [],
        supersede: [],
        settled: [
          {
            status: "told",
            about: "thai place on 5th",
            note: "Suggested; they do not eat peanuts.",
          },
          { status: "bogus", about: "x y", note: "z" },
        ],
        full_rewrite: null,
        reason: "one thing closed",
      }),
      ["open-items"],
    );
    expect(parsed?.settled).toEqual([
      { status: "told", about: "thai place on 5th", note: "Suggested; they do not eat peanuts." },
    ]);
    expect(
      parseOutput('{"notes":[],"full_rewrite":null,"reason":"old shape"}', [])?.settled,
    ).toEqual([]);
  });

  test("what the assistant wrote when a thing closed stands; a changed verdict replaces it", () => {
    const own = settleInFile(
      path,
      {
        status: "ruled-out",
        about: "harbour crane",
        note: "The fishing quest's prop, checked in the files.",
      },
      "2026-03-04",
    );
    const write = (_s: unknown, input: Parameters<typeof settleInFile>[1], opts = {}) =>
      settleInFile(path, input, "2026-03-05", opts);
    const n = applySettled(
      { kind: "person", handle: "+15550100001", displayName: null },
      [
        { status: "ruled-out", about: "the harbour cranes", note: "Maintainer's paraphrase." },
        { status: "told", about: "lighthouse keeper", note: "Pitched; no answer yet." },
      ],
      "test",
      write as never,
    );
    expect(n).toBe(1);
    const live = readSettled(readFileSync(path, "utf8"));
    expect(live.map((e) => e.line)).toContain(own.entry.line);
    expect(live.map((e) => e.about)).toEqual(["harbour crane", "lighthouse keeper"]);

    applySettled(
      { kind: "person", handle: "+15550100001", displayName: null },
      [{ status: "decided", about: "harbour crane", note: "Back in: the quest marker moved." }],
      "test",
      write as never,
    );
    const after = readSettled(readFileSync(path, "utf8"));
    expect(after.find((e) => e.about === "harbour crane")?.status).toBe("decided");
    expect(after).toHaveLength(2);
  });
});

describe("what aged into the archive", () => {
  const archive = (sections: string) =>
    `# Sam Example — archived history\n\n_Aged out._\n${sections}`;

  test("still holds, unless a live entry has taken its place", () => {
    settleInFile(path, { status: "decided", about: "oven supplier", note: "Hale." }, "2026-03-04");
    mkdirSync(join(dir, "archive"));
    writeFileSync(
      archivePathFor(path),
      archive(
        [
          "",
          "## Settled (archived 2026-02-01)",
          "- **2025-11-02** — [ruled out] harbour crane: A quest prop.",
          "- **2025-11-09** — [decided] oven supplier: Brandt.",
          "",
          "## Settled (superseded by a later conversation 2026-02-03)",
          "- **2025-10-01** — [told] harbour crane: Pitched as a lead.",
          "",
          "## Open Items (archived 2026-02-01)",
          "- **2025-10-01** — [done] not a settled entry: it is under another section.",
          "",
        ].join("\n"),
      ),
    );
    const all = allSettled(path);
    expect(all.map((e) => `${e.date} ${e.about} ${e.archived}`)).toEqual([
      "2026-03-04 oven supplier false",
      "2025-11-02 harbour crane true",
    ]);
  });

  test("a file with neither has nothing settled", () => {
    expect(allSettled(path)).toEqual([]);
    expect(allSettled(join(dir, "nobody.md"))).toEqual([]);
  });
});

describe("the size gate", () => {
  test("moves settled entries out by age, however few, and they are still found by name", () => {
    const day = (n: number) =>
      new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
    const filler = Array.from(
      { length: 80 },
      (_, i) => `- **${day(i)}** — learned ${i} ${"detail ".repeat(18).trim()}`,
    );
    // Twenty entries is under the section's count floor and under its bytes:
    // only their age can be what moves the old ten.
    const entry = (n: number, i: number) =>
      `- **${day(n)}** — [ruled out] lead number ${i}: ${"reason ".repeat(8).trim()}`;
    const old = Array.from({ length: 10 }, (_, i) => entry(i, i));
    const young = Array.from({ length: 10 }, (_, i) => entry(100 + i, 10 + i));
    writeFileSync(
      path,
      [
        "# Sam Example",
        "",
        "## Settled",
        "",
        ...old,
        ...young,
        "",
        "## What I've Learned",
        "",
        ...filler,
        "",
      ].join("\n"),
    );
    const today = Date.UTC(2026, 0, 1) + 125 * 86_400_000;
    expect(day(125 - SETTLED_DAYS) > day(9)).toBe(true);
    const r = archivePersonFile("15550100001.md", dir, personArchivableSections(""), today);
    expect(r).not.toBeNull();
    const live = readSettled(readFileSync(path, "utf8"));
    expect(live.map((e) => e.about)).toEqual(
      Array.from({ length: 10 }, (_, i) => `lead number ${10 + i}`),
    );
    const all = allSettled(path);
    expect(all).toHaveLength(20);
    const found = matchSettled(all, "is lead number 0 worth another look?");
    expect(found.map((e) => `${e.about} ${e.archived}`)).toEqual(["lead number 0 true"]);
  });
});

describe("finding an entry by its name", () => {
  const crane = entry("- **2026-03-04** — [ruled out] harbour crane: A quest prop.");
  const thai = entry("- **2026-03-05** — [ruled out] thai place on 5th: Peanuts.");
  const payout = entry("- **2026-03-06** — [told] Instant Payout fee: It is 1.5%, not free.");
  const single = entry("- **2026-03-07** — [done] newsletter: Sent.");
  const all = [crane, thai, payout, single];
  const names = (text: string) => matchSettled(all, text).map((e) => e.about);

  test("the name's words, in any order and form, near each other", () => {
    expect(names("found a crane by the harbour, worth a look?")).toEqual(["harbour crane"]);
    expect(names("prop_harbour_crane_01.ydr at 0x44")).toEqual(["harbour crane"]);
    expect(names("HARBOUR-CRANES are everywhere")).toEqual(["harbour crane"]);
    expect(names("what about instant payouts, is there a fee")).toEqual(["Instant Payout fee"]);
    expect(names("the newsletters went out")).toEqual(["newsletter"]);
  });

  test("not on part of a name, and not on words that are far apart", () => {
    expect(names("the crane operator called")).toEqual([]);
    expect(names("an instant reply about the fee schedule")).toEqual([]);
    const far = `harbour ${"word ".repeat(40)}crane`;
    expect(names(far)).toEqual([]);
    expect(names("")).toEqual([]);
  });

  test("a long name is named by all but one of its words, a short one by every word", () => {
    const video = entry("- **2026-03-08** — [done] oven explainer launch video: Shipped.");
    const hit = (text: string) => matchSettled([video, thai], text).map((e) => e.about);
    expect(termsNeeded(2)).toBe(2);
    expect(termsNeeded(3)).toBe(3);
    expect(termsNeeded(4)).toBe(3);
    expect(termsNeeded(5)).toBe(4);
    // The kind of thing it is gets left out of a later mention.
    expect(hit("is the oven explainer for the launch done")).toEqual([
      "oven explainer launch video",
    ]);
    expect(hit("the oven launch")).toEqual([]);
    // Three key terms: all three, however close two of them are.
    expect(hit("a thai place downtown")).toEqual([]);
    const far = `oven explainer ${"word ".repeat(40)}launch`;
    expect(hit(far)).toEqual([]);
    // A term said many times is still one term.
    expect(hit("oven oven oven explainer explainer oven")).toEqual([]);
  });

  test("several entries, newest first", () => {
    expect(names("thai place on 5th, then the harbour crane")).toEqual([
      "thai place on 5th",
      "harbour crane",
    ]);
  });

  test("a name is its words that carry meaning", () => {
    expect(keyTerms("the Thai places on 5th")).toEqual(["thai", "place", "5th"]);
    expect(keyTerms("prop_dead_crane01")).toEqual(["prop", "dead", "crane", "01"]);
    expect(aboutKey("Thai place on 5th")).toBe(aboutKey("the thai places on 5th"));
    expect(aboutKey("harbour crane")).not.toBe(aboutKey("harbour"));
    expect(keyTerms("of the and")).toEqual([]);
    // Numbered and lettered things are different things.
    expect(aboutKey("phase 2")).not.toBe(aboutKey("phase 3"));
    expect(aboutKey("plan b")).not.toBe(aboutKey("plan c"));
    expect(keyTerms("it's the baker's plan b")).toEqual(["baker", "plan", "b"]);
  });
});

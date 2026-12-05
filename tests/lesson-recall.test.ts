/**
 * A lesson reaches a turn whole, or it does not help.
 *
 * Measured 2026-12-04 on the live index: 229 of 410 lessons were cut across
 * chunks (the chunker splits at `##`, a lesson is a `###`), and a recall line
 * showed the first 200 characters of a chunk. Of 21 lesson lines that reached
 * a real turn in 30 days, 1 showed whether the thing had worked and 8 were the
 * file's own header.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatDb } from "../src/imessage/db.ts";
import { autoRecall, lessonsShown } from "../src/memory/auto-recall.ts";
import { HashEmbedProvider } from "../src/memory/embed-provider.ts";
import { Indexer } from "../src/memory/indexer.ts";
import { VectorStore } from "../src/memory/vector-store.ts";

const chatDbStub = {
  query: () => ({ all: () => [], get: () => ({ n: 0 }) }),
} as unknown as ChatDb;

const sentence = (n: number) =>
  `Step ${n}: the shared list keeps every line a household member wrote, so a sync adds what is new and leaves the rest where it is.`;

/** A lesson long enough that the old chunker cut it in two. */
const LONG_LEARNED = [
  "The screen check refuses any edit that removes a line from the shared note.",
  ...Array.from({ length: 9 }, (_, i) => sentence(i + 1)),
  "The closing fact: add the moved item under its new heading and leave the old line alone.",
].join(" ");

/** Longer than a recall line may be, so the line has to be cut. */
const HUGE_LEARNED = Array.from({ length: 30 }, (_, i) => sentence(i + 1)).join(" ");

const LESSONS = [
  {
    title: "Long videos over 15 MB arrive blurry",
    applies: "sending a video longer than a minute over iMessage",
    learned: "iMessage recompresses anything large; keep it under 15 MB.",
    outcome: "WORKED",
    recorded: "2026-10-06",
  },
  {
    title: "The screen check blocks deleting lines from the shared list",
    applies: "a scheduled sync of the shared kitchen list that moves an item between headings",
    learned: LONG_LEARNED,
    outcome: "REJECTED",
    recorded: "2026-11-24",
  },
  {
    title: "A list sync has three steps",
    applies: "any sync of the shared list",
    learned:
      "Read the whole note first.\n  1. Compare it with the pantry.\n  2. Add what is missing.",
    outcome: "MIXED",
    recorded: "2026-11-26",
  },
  {
    title: "A sync that explains itself in thirty steps",
    applies: "writing up a sync for someone else",
    learned: HUGE_LEARNED,
    outcome: "UNTESTED",
    recorded: "2026-11-27",
  },
];

function subjectFile(): string {
  const out = [
    "# kitchen lists",
    "",
    "_What I've learned about this subject in practice — what worked, what got",
    "rejected, and with whom. Indexed globally, so it surfaces in any conversation._",
  ];
  for (const l of LESSONS) {
    out.push(
      "",
      `### ${l.title}`,
      `- **When it applies:** ${l.applies}`,
      `- **What I learned:** ${l.learned}`,
      // The first lesson says who it came from; recall must not.
      `- **Outcome:** ${l.outcome}${l === LESSONS[0] ? " — Pat's study videos" : ""}`,
      `- **Recorded:** ${l.recorded}`,
    );
  }
  // Written by hand: no Recorded line and an outcome that is a sentence.
  out.push(
    "",
    "### A lesson somebody typed in by hand",
    "- **When it applies:** nobody used the tool",
    "- **What I learned:** a block the tool did not write is still a lesson.",
    "- **Outcome:** Set aside until the list is rebuilt",
    "",
  );
  return out.join("\n");
}

async function indexed() {
  const root = mkdtempSync(join(tmpdir(), "lessons-"));
  mkdirSync(join(root, "domains"), { recursive: true });
  writeFileSync(join(root, "domains", "kitchen-lists.md"), subjectFile());
  const store = new VectorStore(join(root, "v.sqlite"));
  const provider = new HashEmbedProvider("hash", 256);
  store.resetIfModelChanged("hash", 256);
  const indexer = new Indexer(
    chatDbStub,
    store,
    provider,
    { maxChars: 2000, minChars: 1, batchSize: 64, chunkSize: 500, backfillDays: 0 },
    undefined,
    undefined,
    undefined,
    root,
  );
  await indexer.tick();
  return {
    store,
    provider,
    indexer,
    root,
    rows: () => store.rowsWithPrefix("self:domains/kitchen-lists.md#"),
    cleanup: () => {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const flat = (s: string) => s.replace(/\s+/g, " ");

describe("one lesson is one row in the recall index", () => {
  test("every lesson has exactly one row, holding its title, verdict and all of what was learned", async () => {
    const t = await indexed();
    try {
      const rows = t.rows();
      expect(rows.length).toBe(LESSONS.length + 1);
      for (const l of LESSONS) {
        const mine = rows.filter((r) => r.text.includes(l.title));
        expect(mine.length).toBe(1);
        const text = flat(mine[0]!.text);
        expect(text).toContain(l.outcome);
        expect(text).toContain(flat(l.applies));
        // Whole: the last words of the lesson are in the same row as its title.
        expect(text).toContain(flat(l.learned));
      }
    } finally {
      t.cleanup();
    }
  });

  test("a block nobody wrote through the tool is still one lesson, with its outcome as written", async () => {
    const t = await indexed();
    try {
      const mine = t.rows().filter((r) => r.text.includes("A lesson somebody typed in by hand"));
      expect(mine.length).toBe(1);
      expect(mine[0]!.text).toContain("Set aside until the list is rebuilt");
      expect(mine[0]!.text).toContain("a block the tool did not write is still a lesson.");
    } finally {
      t.cleanup();
    }
  });

  test("the file's header is not a row, and who a lesson came from is in none", async () => {
    const t = await indexed();
    try {
      for (const r of t.rows()) {
        expect(r.text).not.toContain("Indexed globally");
        expect(r.text).not.toContain("Pat");
      }
    } finally {
      t.cleanup();
    }
  });

  test("a row is dated by when the lesson was recorded, not when the file last changed", async () => {
    const t = await indexed();
    try {
      const row = t.rows().find((r) => r.text.includes(LESSONS[0]!.title))!;
      expect(row.ts).toBe(Date.parse("2026-10-06T12:00:00"));
    } finally {
      t.cleanup();
    }
  });

  test("a lesson added to the file embeds one row and leaves the others alone", async () => {
    const t = await indexed();
    try {
      const before = new Map(t.rows().map((r) => [r.ref, r.text]));
      const path = join(t.root, "domains", "kitchen-lists.md");
      writeFileSync(
        path,
        `${subjectFile()}\n### One more\n- **When it applies:** later\n- **What I learned:** a new lesson goes at the end.\n- **Outcome:** WORKED\n- **Recorded:** 2026-12-01\n`,
      );
      const { utimesSync } = await import("node:fs");
      const future = new Date(Date.now() + 60_000);
      utimesSync(path, future, future);
      await t.indexer.tick();
      const after = t.rows();
      expect(after.length).toBe(before.size + 1);
      for (const [ref, text] of before) expect(after.find((r) => r.ref === ref)?.text).toBe(text);
    } finally {
      t.cleanup();
    }
  });
});

describe("a recalled lesson is shown whole", () => {
  const ask = {
    chatGuid: "chatA",
    limit: 5,
    minScore: 0.05,
    excludeRecentMs: 24 * 3_600_000,
    deepSplitDays: 7,
    deepLimit: 5,
  };

  test("the line carries the title, the verdict and the lesson to its last sentence", async () => {
    const t = await indexed();
    try {
      const l = LESSONS[1]!;
      const r = await autoRecall(`${l.title} ${l.applies}`, t.provider, t.store, ask);
      const line = r.deepLines.find((x) => x.includes(l.title));
      expect(line).toBeDefined();
      expect(line).toContain("REJECTED");
      expect(line).toContain("The screen check refuses any edit that removes a line");
      expect(line).toContain("leave the old line alone.");
      expect(line!.includes("\n")).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  test("a lesson too long for a line is cut at the end of a sentence and marked", async () => {
    const t = await indexed();
    try {
      const l = LESSONS[3]!;
      const r = await autoRecall(`${l.title} ${l.applies}`, t.provider, t.store, ask);
      const line = r.deepLines.find((x) => x.includes(l.title));
      expect(line).toBeDefined();
      expect(line!.length).toBeLessThan(1_800);
      expect(line!.length).toBeGreaterThan(1_000);
      expect(line!.endsWith(".…")).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});

describe("which lessons a turn was shown is on record", () => {
  test("a record names the lesson, its match and its first line, and nothing else is counted", async () => {
    const t = await indexed();
    try {
      const l = LESSONS[1]!;
      const r = await autoRecall(`${l.title} ${l.applies}`, t.provider, t.store, {
        chatGuid: "chatA",
        limit: 5,
        minScore: 0.05,
        excludeRecentMs: 24 * 3_600_000,
        deepSplitDays: 7,
        deepLimit: 5,
      });
      const shown = lessonsShown(r.deep);
      expect(shown.length).toBeGreaterThan(0);
      const mine = shown.find((x) => x.lesson.includes(l.title))!;
      expect(mine.ref).toMatch(/^kitchen-lists\.md#\d+$/);
      expect(mine.lesson).toBe(`Lesson on kitchen lists (REJECTED): ${l.title}`);
      expect(mine.score).toBeGreaterThan(0);
      // A message or an archived self-note is not a lesson.
      expect(
        lessonsShown([
          { ...r.deep[0]!, ref: "msg:1" },
          { ...r.deep[0]!, ref: "self:archive/SOUL.md#3" },
        ]),
      ).toEqual([]);
    } finally {
      t.cleanup();
    }
  });
});

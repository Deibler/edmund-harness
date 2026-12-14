/**
 * The person or group file as it goes into the system prompt: within its
 * budget, with the operating principles whole, and the rest kept in the
 * order of what matters most (`src/model/subject.ts`).
 *
 * Where the deployment's own persona folder exists, every real file is held
 * to the same invariants; nothing from them is printed.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { renderSubject, subjectCeilingBytes } from "../src/model/subject.ts";

const HINT = "The whole file: `read_person_file`.";
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

function personFile(opts: {
  learned?: number;
  history?: number;
  open?: number;
  principles?: number;
}) {
  const bullets = (prefix: string, n: number) =>
    Array.from(
      { length: n },
      (_, i) => `- ${prefix} ${i + 1}: ${"detail ".repeat(12).trim()}`,
    ).join("\n");
  return [
    "# Sam Example",
    "",
    "## Operating Principles",
    bullets("principle", opts.principles ?? 4),
    "",
    "## Who They Are",
    bullets("profile", 6),
    "",
    "## Our Dynamic",
    bullets("dynamic", 8),
    "",
    "## What I've Learned",
    bullets("learned", opts.learned ?? 10),
    "",
    "### Food",
    "- likes pho",
    "- hates olives",
    "",
    "## Shared History",
    bullets("history", opts.history ?? 10),
    "",
    "## Open Items",
    bullets("open", opts.open ?? 10),
    "",
  ].join("\n");
}

describe("the subject file in the prompt", () => {
  test("a file that fits comes back byte for byte", () => {
    const body = personFile({});
    expect(renderSubject(body, 12 * 1024, HINT)).toBe(body);
  });

  test("a 500 KB file is cut to the budget with its principles whole", () => {
    const body = personFile({ learned: 2_000, history: 2_000, open: 1_500 });
    expect(bytes(body)).toBeGreaterThan(500_000);
    const out = renderSubject(body, 12 * 1024, HINT);
    expect(bytes(out)).toBeLessThanOrEqual(12 * 1024);
    for (let i = 1; i <= 4; i++) expect(out).toContain(`- principle ${i}:`);
    expect(out).toStartWith("# Sam Example");
    expect(out).toEndWith(`${HINT}_`);
    expect(out).toContain("KB in all");
  });

  test("what is kept goes profile, dynamic, open items newest first, then the newest of the rest", () => {
    const body = personFile({ learned: 400, history: 400, open: 400 });
    const out = renderSubject(body, 12 * 1024, HINT);
    // Profile from the top, whole here.
    for (let i = 1; i <= 6; i++) expect(out).toContain(`- profile ${i}:`);
    for (let i = 1; i <= 8; i++) expect(out).toContain(`- dynamic ${i}:`);
    // Open items: the newest, not the oldest.
    expect(out).toContain("- open 400:");
    expect(out).not.toContain("- open 1:");
    expect(out).toMatch(/## Open Items\n\(\d+ older entries not shown\)/);
    // Sections keep their place in the file.
    const order = [
      "## Operating Principles",
      "## Who They Are",
      "## Our Dynamic",
      "## What I've Learned",
      "## Shared History",
      "## Open Items",
    ];
    const at = order.map((h) => out.indexOf(h));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  test("open items take the larger share and starve nothing", () => {
    // Until 2026-12-14 open items were taken before the rest, and a file
    // with many of them showed nothing else that was learned.
    const body = personFile({ learned: 50, history: 50, open: 2_000 });
    const out = renderSubject(body, 12 * 1024, HINT);
    expect(out).toContain("- open 2000:");
    expect(out).toContain("- learned 50:");
    expect(out).toContain("- history 50:");
    const shown = (prefix: string) =>
      out.match(new RegExp(`^- ${prefix} \\d+:`, "gm"))?.length ?? 0;
    expect(shown("open")).toBeGreaterThan(shown("learned"));
    expect(shown("open")).toBeGreaterThan(shown("history"));
    expect(shown("learned")).toBeGreaterThan(10);
    expect(bytes(out)).toBeLessThanOrEqual(12 * 1024);
  });

  test("the rest is shared between its sections, newest first", () => {
    const body = personFile({ learned: 300, history: 300, open: 3 });
    const out = renderSubject(body, 12 * 1024, HINT);
    expect(out).toContain("- learned 300:");
    expect(out).toContain("- history 300:");
    expect(out).not.toContain("- learned 1:");
  });

  test("a ### subsection stays in its section and is cut as one piece", () => {
    const body = personFile({ learned: 3, history: 600, open: 3 });
    const out = renderSubject(body, 12 * 1024, HINT);
    // The subsection is the newest entry of What I've Learned.
    expect(out).toContain("### Food\n- likes pho\n- hates olives");
    expect(out.match(/^## /gm)?.length).toBe(6);
  });

  test("a subsection is one entry of its section, kept or left whole", () => {
    const long = `- hates olives, ${"and says so ".repeat(60).trim()}`;
    const body = personFile({ learned: 3, history: 50, open: 2_000 }).replace(
      "- hates olives",
      long,
    );
    let kept = 0;
    let left = 0;
    for (let budget = 1024; budget <= 12 * 1024; budget += 97) {
      const out = renderSubject(body, budget, HINT);
      if (out.includes("### Food")) {
        expect(out).toContain(`### Food\n- likes pho\n${long}`);
        kept += 1;
      } else {
        expect(out).not.toContain("likes pho");
        expect(out).not.toContain("hates olives");
        left += 1;
      }
    }
    // Both happened, or the loop proved nothing.
    expect(kept).toBeGreaterThan(0);
    expect(left).toBeGreaterThan(0);
  });

  test("principles larger than the budget are still whole", () => {
    const body = personFile({ principles: 200, learned: 50 });
    const out = renderSubject(body, 4 * 1024, HINT);
    for (let i = 1; i <= 200; i++) expect(out).toContain(`- principle ${i}:`);
  });
  test("no section waits for another to finish", () => {
    const body = personFile({ learned: 400, history: 400, open: 400 });
    const out = renderSubject(body, 12 * 1024, HINT);
    for (const prefix of ["learned", "history", "open"]) {
      expect(out).toContain(`- ${prefix} 400:`);
      expect(out).toContain(`- ${prefix} 395:`);
    }
  });
});

function withSections(body: string, extra: string): string {
  return body.replace("## Who They Are", `${extra}\n\n## Who They Are`);
}
const settledLines = (n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `- **2026-01-${String((i % 28) + 1).padStart(2, "0")}** — [ruled out] lead ${i + 1}: ${"reason ".repeat(10).trim()}`,
  ).join("\n");

describe("what is settled, and the standing rules", () => {
  test("settled entries are kept, newest first, however full the rest is", () => {
    const body = withSections(
      personFile({ learned: 400, history: 400, open: 2_000 }),
      `## Settled\n${settledLines(8)}`,
    );
    const out = renderSubject(body, 12 * 1024, HINT);
    for (let i = 1; i <= 8; i++) expect(out).toContain(`[ruled out] lead ${i}:`);
    // Straight after the principles, where it is read before the history.
    expect(out.indexOf("## Settled")).toBeGreaterThan(out.indexOf("## Operating Principles"));
    expect(out.indexOf("## Settled")).toBeLessThan(out.indexOf("## Who They Are"));
  });

  test("the settled allowance is its own, and has an end", () => {
    const body = withSections(
      personFile({ learned: 400, history: 400, open: 400 }),
      `## Settled\n${settledLines(600)}`,
    );
    const budget = 12 * 1024;
    const out = renderSubject(body, budget, HINT);
    expect(bytes(out)).toBeGreaterThan(budget);
    expect(bytes(out)).toBeLessThanOrEqual(subjectCeilingBytes(budget));
    expect(out).toContain("[ruled out] lead 600:");
    expect(out).not.toContain("[ruled out] lead 1:");
    expect(out).toMatch(/## Settled\n\(\d+ older entries not shown\)/);
    // The allowance is not taken from the rest: the profile and the newest
    // of every other section are still there.
    for (let i = 1; i <= 6; i++) expect(out).toContain(`- profile ${i}:`);
    expect(out).toContain("- learned 400:");
    expect(out).toContain("- open 400:");
  });

  test("a file the allowance makes room for comes back whole", () => {
    const base = personFile({ learned: 40, history: 30, open: 30 });
    const body = withSections(base, `## Settled\n${settledLines(10)}`);
    const budget = bytes(body) - 600;
    expect(bytes(base)).toBeLessThan(budget);
    expect(renderSubject(body, budget, HINT)).toBe(body);
  });

  test("standing rules are read from the top, and say how many more there are", () => {
    const rules = Array.from(
      { length: 300 },
      (_, i) => `- standing ${i + 1}: ${"rule ".repeat(14).trim()}`,
    ).join("\n");
    const body = withSections(
      personFile({ learned: 200, history: 200, open: 200 }),
      `## Standing Rules\n${rules}`,
    );
    const out = renderSubject(body, 12 * 1024, HINT);
    expect(out).toContain("- standing 1:");
    expect(out).not.toContain("- standing 300:");
    expect(out).toMatch(/- standing \d+: [^\n]+\n\(\d+ more not shown\)/);
    expect(bytes(out)).toBeLessThanOrEqual(12 * 1024);
  });
});

describe("the deployment's own files, where they exist", () => {
  const roots = [
    { dir: join(import.meta.dir, "..", "persona", "people"), budget: 12 * 1024 },
    { dir: join(import.meta.dir, "..", "persona", "groups"), budget: 8 * 1024 },
  ].filter((r) => existsSync(r.dir));

  test.skipIf(roots.length === 0)("each is within its budget, or is its principles alone", () => {
    const wrong: string[] = [];
    let checked = 0;
    for (const { dir, budget } of roots) {
      for (const f of readdirSync(dir).filter((n) => n.endsWith(".md") && n !== "README.md")) {
        const body = readFileSync(join(dir, f), "utf8");
        const out = renderSubject(body, budget, HINT);
        checked += 1;
        const principles =
          body.match(/^## Operating Principles\n[\s\S]*?(?=^## |(?![\s\S]))/m)?.[0] ?? "";
        const fits = bytes(out) <= subjectCeilingBytes(budget) || bytes(principles) + 2048 > budget;
        const whole = principles
          .split("\n")
          .filter((l) => l.trim())
          .every((l) => out.includes(l));
        if (!fits || !whole)
          wrong.push(`${bytes(body)} B file -> ${bytes(out)} B (budget ${budget})`);
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });
});

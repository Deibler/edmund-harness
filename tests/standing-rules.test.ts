/**
 * A rule leaves the operating principles on purpose or not at all
 * (`src/persona/consolidate.ts` `reconcile`, `src/persona/standing.ts`):
 * kept as written, revised by a named successor, dropped as contradicted,
 * or moved to the standing rules. Until 2026-12-14 a rule the consolidator
 * did not repeat was gone from the file, the archive and recall.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archivePathFor } from "../src/persona/archive.ts";
import {
  CONSOLIDATION_PROMPT,
  GROUP_CONSOLIDATION_PROMPT,
  consolidatePerson,
  parseConsolidation,
  reconcile,
} from "../src/persona/consolidate.ts";
import { type Principle, readPrinciples, renderPrinciples } from "../src/persona/principles.ts";
import {
  MAX_STANDING,
  type StandingRule,
  readStanding,
  standingLine,
  withStanding,
} from "../src/persona/standing.ts";

const rule = (n: number) =>
  `Rule number ${n}: do the specific thing this person wants, every time.`;
const P = (n: number, ...evidence: string[]): Principle => ({ rule: rule(n), evidence });
const LIST = [P(1, "2026-01-01"), P(2, "2026-01-02"), P(3, "2026-01-03")];
const TODAY = "2026-03-10";

describe("holding an answer against the list it was asked about", () => {
  test("a kept rule keeps its words and gains evidence", () => {
    const r = reconcile(
      LIST,
      [],
      {
        principles: [
          { from: 1, rule: rule(1), evidence: ["2026-03-01"] },
          { from: 2, rule: rule(2), evidence: [] },
          { from: 3, rule: rule(3), evidence: [] },
        ],
        retired: [],
        revised: "no change",
      },
      TODAY,
    );
    expect(r.principles[0]).toEqual({ rule: rule(1), evidence: ["2026-01-01", "2026-03-01"] });
    expect([r.kept, r.revised, r.added, r.displaced.length, r.contradicted.length]).toEqual([
      3, 0, 0, 0, 0,
    ]);
    expect(r.standing).toEqual([]);
  });

  test("a rule the answer leaves out is standing, not gone", () => {
    const r = reconcile(
      LIST,
      [],
      {
        principles: [
          { from: 1, rule: rule(1), evidence: [] },
          { from: null, rule: rule(9), evidence: ["2026-03-09"] },
        ],
        retired: [{ from: "2", why: "displaced", note: "rule 9 matters more" }],
        revised: "added 9",
      },
      TODAY,
    );
    expect(r.principles.map((p) => p.rule)).toEqual([rule(1), rule(9)]);
    // Rule 2 was named as displaced; rule 3 was not named at all. Both stand.
    expect(r.standing.map((s) => s.rule)).toEqual([rule(2), rule(3)]);
    expect(r.standing.every((s) => s.since === TODAY)).toBe(true);
    expect([r.kept, r.added, r.displaced.length]).toEqual([1, 1, 2]);
  });

  test("only a rule named as contradicted is dropped, and why is kept", () => {
    const r = reconcile(
      LIST,
      [],
      {
        principles: [{ from: 1, rule: rule(1), evidence: [] }],
        retired: [
          { from: "2", why: "contradicted", note: "said on 03-08 they now want the opposite" },
        ],
        revised: "dropped 2",
      },
      TODAY,
    );
    expect(r.contradicted).toEqual([
      { rule: rule(2), note: "said on 03-08 they now want the opposite" },
    ]);
    expect(r.standing.map((s) => s.rule)).toEqual([rule(3)]);
  });

  test("a successor that names its number revises the rule, and the old words do not linger", () => {
    const sharper = "Rule number 2, sharper: do it before they ask, and say so in one line.";
    const r = reconcile(
      LIST,
      [],
      {
        principles: [
          { from: 1, rule: rule(1), evidence: [] },
          { from: 2, rule: sharper, evidence: ["2026-03-09"] },
          { from: 3, rule: rule(3), evidence: [] },
        ],
        retired: [],
        revised: "sharpened 2",
      },
      TODAY,
    );
    expect(r.principles[1]).toEqual({ rule: sharper, evidence: ["2026-01-02", "2026-03-09"] });
    expect([r.kept, r.revised]).toEqual([2, 1]);
    expect(r.standing).toEqual([]);
  });

  test("an answer in the old shape is matched by its words", () => {
    const r = reconcile(
      LIST,
      [],
      { principles: [P(3), P(1), P(7)], retired: [], revised: "" },
      TODAY,
    );
    expect([r.kept, r.added]).toEqual([2, 1]);
    expect(r.standing.map((s) => s.rule)).toEqual([rule(2)]);
  });

  test("a standing rule can come back, or be dropped as contradicted, by its S number", () => {
    const standing: StandingRule[] = [
      { ...P(5, "2025-12-01"), since: "2026-02-01" },
      { ...P(6), since: "2026-02-02" },
    ];
    const r = reconcile(
      LIST,
      standing,
      {
        principles: [
          { from: 1, rule: rule(1), evidence: [] },
          { from: 2, rule: rule(2), evidence: [] },
          { from: 3, rule: rule(3), evidence: [] },
          { from: null, rule: rule(5), evidence: ["2026-03-09"] },
        ],
        retired: [{ from: "S2", why: "contradicted", note: "they changed their mind" }],
        revised: "",
      },
      TODAY,
    );
    expect(r.restored).toBe(1);
    expect(r.principles.at(-1)).toEqual({ rule: rule(5), evidence: ["2025-12-01", "2026-03-09"] });
    expect(r.standing).toEqual([]);
    expect(r.contradicted.map((c) => c.rule)).toEqual([rule(6)]);
  });

  test("a standing rule cannot be 'displaced': it stays", () => {
    const standing: StandingRule[] = [{ ...P(5), since: "2026-02-01" }];
    const r = reconcile(
      LIST,
      standing,
      {
        principles: LIST.map((p, i) => ({ ...p, from: i + 1 })),
        retired: [{ from: "S1", why: "displaced", note: "" }],
        revised: "",
      },
      TODAY,
    );
    expect(r.standing).toEqual(standing);
  });

  test("an answer with no rules keeps the list and moves nothing", () => {
    const r = reconcile(LIST, [], { principles: [], retired: [], revised: "" }, TODAY);
    expect(r.principles).toEqual(LIST);
    expect(r.standing).toEqual([]);
    expect(r.displaced).toEqual([]);
  });

  test("the standing rules are bounded: the oldest arrivals are handed on, not lost", () => {
    const standing: StandingRule[] = Array.from({ length: MAX_STANDING }, (_, i) => ({
      ...P(100 + i),
      since: "2026-02-01",
    }));
    const r = reconcile(
      LIST,
      standing,
      { principles: [{ from: 1, rule: rule(1), evidence: [] }], retired: [], revised: "" },
      TODAY,
    );
    expect(r.standing).toHaveLength(MAX_STANDING);
    expect(r.standing.slice(0, 2).map((s) => s.rule)).toEqual([rule(2), rule(3)]);
    expect(r.overflow.map((s) => s.rule)).toEqual([rule(118), rule(119)]);
  });

  test("every rule of the list is somewhere afterwards, whatever the answer", () => {
    const answers = [
      { principles: [P(1)], retired: [], revised: "" },
      {
        principles: [P(8), P(9)],
        retired: [{ from: "1", why: "contradicted" as const, note: "x" }],
        revised: "",
      },
      {
        principles: [
          { from: 3, rule: "A wholly different third rule, rewritten for a reason.", evidence: [] },
        ],
        retired: [],
        revised: "",
      },
      {
        principles: [{ from: 99, rule: rule(2), evidence: [] }],
        retired: [{ from: "S9", why: "contradicted" as const, note: "" }],
        revised: "",
      },
    ];
    for (const answer of answers) {
      const r = reconcile(LIST, [], answer, TODAY);
      const accounted = r.kept + r.revised + r.displaced.length + r.contradicted.length;
      expect(accounted).toBe(LIST.length);
      const dropped = new Set(r.contradicted.map((c) => c.rule));
      for (const was of LIST) {
        if (dropped.has(was.rule)) continue;
        const inList = r.principles.some((p) => p.rule === was.rule);
        const standing = r.standing.some((s) => s.rule === was.rule);
        const revised = r.revised > 0 && !inList && !standing;
        expect(inList || standing || revised).toBe(true);
      }
    }
  });
});

describe("the pass's answer", () => {
  test("carries numbers and retirements; a bad retirement reads as the safe one", () => {
    const a = parseConsolidation(
      JSON.stringify({
        principles: [
          { from: 2, rule: rule(2), evidence: ["2026-01-02", "junk"] },
          { from: null, rule: rule(9), evidence: [] },
          { from: "2", rule: rule(4), evidence: [] },
        ],
        retired: [
          { from: 1, why: "contradicted", note: "n" },
          { from: "s3", why: "who knows", note: "m" },
          { from: "third", why: "contradicted" },
        ],
        revised: "r",
      }),
    );
    expect(a?.principles).toEqual([
      { from: 2, rule: rule(2), evidence: ["2026-01-02"] },
      { rule: rule(9), evidence: [] },
      { rule: rule(4), evidence: [] },
    ]);
    expect(a?.retired).toEqual([
      { from: "1", why: "contradicted", note: "n" },
      { from: "S3", why: "displaced", note: "m" },
    ]);
  });

  test("both prompts ask for every rule to be accounted for, and number the list", () => {
    for (const prompt of [CONSOLIDATION_PROMPT, GROUP_CONSOLIDATION_PROMPT]) {
      expect(prompt).toContain("ACCOUNT FOR EVERY RULE");
      expect(prompt).toContain('"retired"');
      expect(prompt).toContain("WORD\n  FOR WORD");
    }
  });
});

describe("the section in the file", () => {
  const body = [
    "# Sam Example",
    "",
    renderPrinciples(LIST, 5, "person", "2026-03-01"),
    "",
    "## Who They Are",
    "",
    "- Runs a bakery.",
    "",
  ].join("\n");
  const rules: StandingRule[] = [
    { ...P(5, "2026-01-05", "2026-02-05"), since: "2026-03-10" },
    { ...P(6), since: "2026-02-01" },
  ];

  test("is written under the principles and reads back", () => {
    const next = withStanding(body, rules);
    expect(readStanding(next)).toEqual(rules);
    expect(next.indexOf("## Standing Rules")).toBeGreaterThan(
      next.indexOf("## Operating Principles"),
    );
    expect(next.indexOf("## Standing Rules")).toBeLessThan(next.indexOf("## Who They Are"));
    expect(readPrinciples(next)).toEqual(readPrinciples(body));
    expect(standingLine(rules[0]!)).toBe(
      `- ${rule(5)} _(2026-01-05, 2026-02-05; standing since 2026-03-10)_`,
    );
    expect(standingLine(rules[1]!)).toBe(`- ${rule(6)} _(standing since 2026-02-01)_`);
  });

  test("is replaced in place, sits under a settled section, and goes when empty", () => {
    const once = withStanding(body, rules);
    const twice = withStanding(once, [rules[1]!]);
    expect(readStanding(twice)).toEqual([rules[1]!]);
    expect(twice.match(/## Standing Rules/g)).toHaveLength(1);
    expect(withStanding(twice, []).replace(/\n{2,}/g, "\n")).toBe(body.replace(/\n{2,}/g, "\n"));
    const settled = body.replace(
      "## Who They Are",
      "## Settled\n\n- **2026-03-01** — [done] x y: z\n\n## Who They Are",
    );
    const under = withStanding(settled, rules);
    expect(under.indexOf("## Standing Rules")).toBeGreaterThan(under.indexOf("## Settled"));
    expect(under.indexOf("## Standing Rules")).toBeLessThan(under.indexOf("## Who They Are"));
    expect(withStanding(body, [])).toBe(body);
  });
});

describe("a pass over a real file", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "standing-"));
    path = join(dir, "15550100001.md");
    writeFileSync(
      path,
      [
        "# Sam Example",
        "",
        renderPrinciples(LIST, 5, "person", "2026-03-01"),
        "",
        "## What I've Learned",
        "",
        "- **2026-03-08** — Asked twice for the short version first.",
        "",
      ].join("\n"),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (answer: unknown) =>
    consolidatePerson(
      "p",
      async () => JSON.stringify(answer),
      undefined,
      () => path,
    );

  test("the prompt numbers the list and shows the standing rules", async () => {
    writeFileSync(
      path,
      withStanding(readFileSync(path, "utf8"), [{ ...P(5), since: "2026-02-01" }]),
    );
    let seen = "";
    await consolidatePerson(
      "p",
      async (_s, user) => {
        seen = user;
        return JSON.stringify({ principles: [], revised: "" });
      },
      undefined,
      () => path,
    );
    expect(seen).toContain(`[1] ${rule(1)} (2026-01-01)`);
    expect(seen).toContain(`[3] ${rule(3)}`);
    expect(seen).toContain(`[S1] ${rule(5)}`);
  });

  test("a displaced rule is in the file afterwards, and a contradicted one is not", async () => {
    const r = await run({
      principles: [
        { from: 1, rule: rule(1), evidence: ["2026-03-08"] },
        { from: null, rule: rule(9), evidence: ["2026-03-08"] },
      ],
      retired: [
        { from: 2, why: "displaced", note: "9 matters more" },
        { from: 3, why: "contradicted", note: "they said the opposite on 03-08" },
      ],
      revised: "9 in, 2 standing, 3 dropped",
    });
    expect(r.ok).toBe(true);
    const body = readFileSync(path, "utf8");
    expect(readPrinciples(body).map((p) => p.rule)).toEqual([rule(1), rule(9)]);
    expect(readStanding(body).map((s) => s.rule)).toEqual([rule(2)]);
    expect(body).not.toContain(rule(3));
    // What was learned is untouched.
    expect(body).toContain("- **2026-03-08** — Asked twice for the short version first.");
  });

  test("an answer that forgets rules loses none of them", async () => {
    await run({ principles: [{ rule: rule(9), evidence: [] }], revised: "started over" });
    const body = readFileSync(path, "utf8");
    expect(readPrinciples(body).map((p) => p.rule)).toEqual([rule(9)]);
    expect(readStanding(body).map((s) => s.rule)).toEqual([rule(1), rule(2), rule(3)]);
  });

  test("past the bound, the oldest standing rules go to the archive", async () => {
    const many: StandingRule[] = Array.from({ length: MAX_STANDING }, (_, i) => ({
      ...P(100 + i),
      since: "2026-02-01",
    }));
    writeFileSync(path, withStanding(readFileSync(path, "utf8"), many));
    await run({ principles: [{ from: 1, rule: rule(1), evidence: [] }], revised: "" });
    const body = readFileSync(path, "utf8");
    expect(readStanding(body)).toHaveLength(MAX_STANDING);
    const archive = readFileSync(archivePathFor(path), "utf8");
    expect(archive).toContain("## Standing Rules (archived ");
    expect(archive).toContain(rule(119));
    expect(archive).toContain(rule(118));
    expect(archive).not.toContain(rule(117));
  });
});

/**
 * The assistant fits a person's mood and length and keeps its own wording.
 *
 * The venue files used to say to mirror casing and register, one learned rule
 * said to reply in someone's lowercase shorthand, and the rules for
 * disagreeing sat in a file no conversation loads. These hold the places a
 * line like that could come back. Whether a model obeys is an A/B, not a test.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { OUTPUT_RULES } from "../src/model/system-prompt.ts";
import { CONSOLIDATION_PROMPT, GROUP_CONSOLIDATION_PROMPT } from "../src/persona/consolidate.ts";

const ROOT = join(import.meta.dir, "..");
/** An instruction to copy how someone writes. */
const COPIES =
  /\b(match|mirror|copy|reply in|write in|use) (?:\w+'s|their|his|her|the room's|the group's) (?:register|casing|slang|spelling|shorthand|emojis?|punctuation)\b|\bMirror it\b|\bstyle sample\b/i;

const dirs = ["persona.example", "persona"].filter((d) => existsSync(join(ROOT, d, "IDENTITY.md")));

describe("the assistant keeps its own voice", () => {
  test("the check catches the lines that caused it", () => {
    for (const line of [
      "Match their register — one-liner in, one-liner out.",
      "The last few messages are a style sample — length, casing, punctuation, heat. Mirror it.",
      "Reply in Riley's register: a line or two of lowercase shorthand at most.",
    ])
      expect(line).toMatch(COPIES);
  });

  test("the output contract asks for its own words", () => {
    expect(OUTPUT_RULES).toContain("Meet their mood in your own words");
    expect(OUTPUT_RULES).toContain("Most texts need no emoji");
  });

  for (const dir of dirs) {
    test(`${dir}: no shared file says to copy how people write`, () => {
      for (const f of ["IDENTITY.md", "SOUL.md", "VENUE_DM.md", "VENUE_GROUP.md", "AGENTS.md"]) {
        const path = join(ROOT, dir, f);
        if (existsSync(path))
          expect(`${f}: ${readFileSync(path, "utf8").match(COPIES)?.[0]}`).toBe(`${f}: undefined`);
      }
    });

    test(`${dir}: voice and disagreement are in the file every turn reads`, () => {
      const identity = readFileSync(join(ROOT, dir, "IDENTITY.md"), "utf8");
      expect(identity).toContain("## Your voice");
      expect(identity).toContain("## When you see it differently");
      expect(identity).toContain("let the work show it");
    });
  }

  test("both passes that write rules about people are told not to", () => {
    for (const prompt of [CONSOLIDATION_PROMPT, GROUP_CONSOLIDATION_PROMPT])
      expect(prompt).toContain("It never tells me to write like them");
  });

  test("no learned rule about a person or room says to copy them", () => {
    const found: string[] = [];
    for (const kind of ["people", "groups"]) {
      const dir = join(ROOT, "persona", kind);
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir).filter((n) => n.endsWith(".md"))) {
        const rules = readFileSync(join(dir, f), "utf8")
          .split("## Operating Principles")[1]
          ?.split("\n## ")[0];
        if (rules && COPIES.test(rules)) found.push(`${kind}/${f}`);
      }
    }
    expect(found).toEqual([]);
  });
});

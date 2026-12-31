/**
 * The system prompt every turn of every conversation carries has a ceiling.
 *
 * A token in the shared prompt is paid in every turn of every chat, about
 * fifty times what the same token costs in one person's file (CLAUDE.md,
 * Part 2). It grew without anyone deciding it should: SOUL.md, HOME.md, the
 * tool text and the skill index each added a little. Now growth is a failed
 * test, and raising a ceiling is a decision made in a diff.
 *
 * After the Dec 18 consolidation, leave about 2 KB for growth. Count the
 * rendered DM venue under persona even when it contains the sender token.
 * Raised by 1.5 KB on 2026-12-21 for HEALTH_RULES: its list of real
 * emergencies and its worked example are what the measurement rests on.
 * A fresh checkout with no persona still counts the legacy fallback as code.
 * Lowered by 2.8 KB on 2026-12-29: the printer's steps and the weather tools'
 * habits are in their skills, and only what holds without them stayed here.
 * The whole came down 10 KB more that day: the home notes are a summary now,
 * for the people they are for, with the rest opened on request.
 * What a conversation carries beyond this text (the CLI's tools and lists) was
 * the larger half: see `UNUSED_BUILTINS` in src/security/policy.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { readPersonaFile } from "../src/model/persona.ts";
import { skillIndexFor } from "../src/skills/index-text.ts";

const CEILING = {
  dm: { whole: 64_500, code: 38_000 },
  group: { whole: 70_700, code: 38_000 },
};
/** Looking for a name opens the database there, and would make one in the checkout. */
const noNames = mkdtempSync(join(tmpdir(), "prompt-budget-"));
afterAll(() => rmSync(noNames, { recursive: true, force: true }));
/** Nobody the books know, so the prompt calls them by their number. */
const SENDER = "+15550100009";
const PERSONA_FILES = ["IDENTITY.md", "SOUL.md"];
const hasPersona = existsSync(join(import.meta.dir, "..", "persona", "IDENTITY.md"));

function measure(kind: "dm" | "group", operator = false): { whole: number; code: number } {
  const config = loadConfig();
  // Measured as the conversation that is told the most: every section that is
  // kept to an audience, whoever it is for.
  for (const section of config.prompt_sections) section.audience = ["everyone"];
  if (operator) {
    config.security.operator_handles = [SENDER];
    config.security.model_host_access = "full";
  }
  const sessionKey = (
    kind === "dm" ? `imessage:dm:${SENDER}` : "imessage:group:any;+;chat000000000000"
  ) as never;
  let skillIndex = "";
  try {
    skillIndex = skillIndexFor({ config, dataDir: config.paths.data_dir, sessionKey });
  } catch {
    // No data folder (CI): the index is built from the tracked skills alone below.
  }
  const prompt = buildRunSystemPrompt(
    {
      sessionKey,
      senderLabel: SENDER,
      senderHandle: kind === "dm" ? SENDER : null,
      sandboxPath: "/tmp/none",
      skillIndex,
    },
    { ...config, paths: { ...config.paths, data_dir: noNames } },
  );
  let persona = 0;
  for (const f of [...PERSONA_FILES, ...config.prompt_sections.map((s) => s.file)]) {
    const text = readPersonaFile(f);
    if (text && prompt.includes(text)) persona += Buffer.byteLength(text);
  }
  const venue = readPersonaFile(kind === "dm" ? "VENUE_DM.md" : "VENUE_GROUP.md");
  if (venue && config.behavior.separate_group_prompts !== false) {
    const rendered = kind === "dm" ? venue.replaceAll("{{senderLabel}}", SENDER) : venue;
    expect(prompt.includes(`# Venue\n\n${rendered}`)).toBe(true);
    persona += Buffer.byteLength(rendered);
  }
  const whole = Buffer.byteLength(prompt);
  return { whole, code: whole - persona };
}

describe("the shared system prompt's size", () => {
  test("the operator instructions fit the same DM budget", () => {
    const size = measure("dm", true);
    expect(size.code).toBeLessThanOrEqual(CEILING.dm.code);
    if (hasPersona) expect(size.whole).toBeLessThanOrEqual(CEILING.dm.whole);
  });
  for (const kind of ["dm", "group"] as const) {
    test(`the ${kind} prompt's code-built part is within its ceiling`, () => {
      expect(measure(kind).code).toBeLessThanOrEqual(CEILING[kind].code);
    });

    test.skipIf(!hasPersona)(`the whole ${kind} prompt is within its ceiling`, () => {
      expect(measure(kind).whole).toBeLessThanOrEqual(CEILING[kind].whole);
    });
  }
});

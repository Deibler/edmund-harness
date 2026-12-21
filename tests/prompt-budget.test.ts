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
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { readPersonaFile } from "../src/model/persona.ts";
import { skillIndexFor } from "../src/skills/index-text.ts";

const CEILING = {
  dm: { whole: 76_500, code: 38_000 },
  group: { whole: 82_500, code: 38_000 },
};
const SENDER = "Nobody";
const PERSONA_FILES = ["IDENTITY.md", "SOUL.md", "HOME.md"];
const hasPersona = existsSync(join(import.meta.dir, "..", "persona", "IDENTITY.md"));

function measure(kind: "dm" | "group", operator = false): { whole: number; code: number } {
  const config = loadConfig();
  if (operator) {
    config.security.operator_handles = ["+15550100009"];
    config.security.model_host_access = "full";
  }
  const sessionKey = (
    kind === "dm" ? "imessage:dm:+15550100009" : "imessage:group:any;+;chat000000000000"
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
      senderHandle: kind === "dm" ? "+15550100009" : null,
      sandboxPath: "/tmp/none",
      skillIndex,
    },
    config,
  );
  let persona = 0;
  for (const f of PERSONA_FILES) {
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

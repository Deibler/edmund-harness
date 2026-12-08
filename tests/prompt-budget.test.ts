/**
 * The system prompt every turn of every conversation carries has a ceiling.
 *
 * A token in the shared prompt is paid in every turn of every chat, about
 * fifty times what the same token costs in one person's file (CLAUDE.md,
 * Part 2). It grew without anyone deciding it should: SOUL.md, HOME.md, the
 * tool text and the skill index each added a little. Now growth is a failed
 * test, and raising a ceiling is a decision made in a diff.
 *
 * Ceilings, measured 2026-12-05 with no person or group file in the prompt:
 *   - the whole prompt, where this deployment's persona/ exists: 94,914 bytes
 *     for a DM and 100,375 for a group;
 *   - the part built by code (everything not read from persona/), checked
 *     everywhere, CI included: 61,657 and 56,927 here, 54,740 and 55,947 with
 *     the example config.
 *
 * Raised 2026-12-08 for the Grok integration's section
 * (integrations/grok-cli/instructions.md), trimmed to about 440 bytes:
 * DM whole 95,000 to 95,500 and code 62,000 to 62,250, group whole 100,500
 * to 101,000. Without the integration the prompt is back under the old ones.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { readPersonaFile } from "../src/model/persona.ts";
import { skillIndexFor } from "../src/skills/index-text.ts";

const CEILING = {
  dm: { whole: 95_500, code: 62_250 },
  group: { whole: 101_000, code: 57_500 },
};
const PERSONA_FILES = ["IDENTITY.md", "SOUL.md", "HOME.md", "VENUE_DM.md", "VENUE_GROUP.md"];
const hasPersona = existsSync(join(import.meta.dir, "..", "persona", "IDENTITY.md"));

function measure(kind: "dm" | "group"): { whole: number; code: number } {
  const config = loadConfig();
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
      senderLabel: "Nobody",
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
  const whole = Buffer.byteLength(prompt);
  return { whole, code: whole - persona };
}

describe("the shared system prompt's size", () => {
  for (const kind of ["dm", "group"] as const) {
    test(`the ${kind} prompt's code-built part is within its ceiling`, () => {
      expect(measure(kind).code).toBeLessThanOrEqual(CEILING[kind].code);
    });

    test.skipIf(!hasPersona)(`the whole ${kind} prompt is within its ceiling`, () => {
      expect(measure(kind).whole).toBeLessThanOrEqual(CEILING[kind].whole);
    });
  }
});

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolContext } from "../../../src/mcp/context.ts";
import { DETAIL_KEYS } from "../src/profiles.ts";
import { printerTools } from "../tools.ts";

/**
 * The printing skill teaches setting keys by name. A key that is misspelt,
 * or that a later Bambu Studio renames, is taught wrong for as long as
 * nobody slices with it: the tool reports a key that did not take, but only
 * after the model has been told to use it. So every key the notes name is
 * held to the table of keys this slicer accepts (setting-keys.tsv, made by
 * slicing with the installed version), and so is every key the code adds on
 * its own.
 */

const SKILL = join(import.meta.dir, "..", "..", "..", "skills", "printing");
const REF = join(SKILL, "references");
const table = readFileSync(join(REF, "setting-keys.tsv"), "utf8").trim().split("\n");
const header = table[0]!.split("\t");
const keys = new Set(table.slice(1).map((line) => line.split("\t")[0]!));

// The notes about designing are full of Python, whose arguments look like keys.
const CODE_NOTES = new Set(["design.md", "cad-kit.md"]);
const notes = readdirSync(REF)
  .filter((f) => f.endsWith(".md") && !CODE_NOTES.has(f))
  .map((f) => ({ name: f, text: readFileSync(join(REF, f), "utf8") }));
notes.push({ name: "SKILL.md", text: readFileSync(join(SKILL, "SKILL.md"), "utf8") });

// Names in backticks that are not slicer keys: the tools and their arguments
// (read from the tools themselves), and words of Bambu's file formats.
const tools = printerTools({
  config: {
    printer: { enabled: true },
    security: { operator_handles: ["+15555550100"] },
    alerts: { operator_handle: "" },
    owner: { name: "Alex Example" },
  },
  sessionKey: "imessage:dm:+15555550101",
  chatGuids: [],
  sandboxPath: "/tmp",
  dataDir: "/tmp",
} as unknown as ToolContext);
const toolWords = new Set<string>();
const walk = (shape: unknown): void => {
  const s = shape as { shape?: Record<string, unknown>; _def?: Record<string, unknown> };
  for (const [k, v] of Object.entries(s?.shape ?? {})) {
    toolWords.add(k);
    walk(v);
  }
  for (const inner of ["innerType", "element", "in", "out", "left", "right"]) {
    const v = s?._def?.[inner];
    if (v && typeof v === "object") walk(v);
  }
};
for (const t of tools) {
  toolWords.add(t.name);
  walk(t.inputSchema);
}
const FORMAT_WORDS = new Set(
  `height_ranges range_params print_params assembled_params assemble_index min_z max_z
   layer_config_ranges layer_heights_profile opt_key object_id values_or_unit
   textured_pei smooth_pei cool_plate engineering_plate extra_fine first_layer iso_back
   message_contact send_attachment web_fetch blind_check media_paths sliced_view
   has_scarf_joint_seam`.split(/\s+/),
);
const notAKey = (word: string) => toolWords.has(word) || FORMAT_WORDS.has(word);

describe("the setting keys the printing skill teaches", () => {
  test("the table is the one the notes describe", () => {
    expect(header.slice(0, 3)).toEqual(["key", "default", "kind"]);
    expect(keys.size).toBeGreaterThan(500);
    for (const k of ["wall_generator", "outer_wall_speed", "ironing_type", "slow_down_layer_time"])
      expect([k, keys.has(k)]).toEqual([k, true]);
  });

  test("every key named with a value, in backticks or in a settings block, is a key this slicer accepts", () => {
    const unknown: string[] = [];
    let seen = 0;
    for (const { name, text } of notes) {
      // `key: value` and `key = value` in backticks.
      for (const [, token] of text.matchAll(/`([^`\n]+)`/g)) {
        const m = token!.match(/^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[:=]\s*\S/);
        if (!m || notAKey(m[1]!)) continue;
        seen += 1;
        if (!keys.has(m[1]!)) unknown.push(`${name}: \`${token}\``);
      }
      // {"key": value, ...} in fenced blocks.
      for (const [, block] of text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)) {
        if (!block!.trimStart().startsWith("{")) continue;
        for (const [, k] of block!.matchAll(/"([a-z][a-z0-9_]*)"\s*:/g)) {
          if (notAKey(k!)) continue;
          seen += 1;
          if (!keys.has(k!)) unknown.push(`${name}: "${k}" in a settings block`);
        }
      }
    }
    expect(unknown).toEqual([]);
    // The notes do name keys this way; a check that found none would be checking nothing.
    expect(seen).toBeGreaterThan(60);
  });

  test("every bare key-shaped name in the settings notes is a key, a tool word, or a word of the file format", () => {
    const unknown: string[] = [];
    for (const { name, text } of notes) {
      if (name === "SKILL.md" || name === "makerworld.md" || name === "p2s.md") continue;
      for (const [, token] of text.matchAll(/`([^`\n]+)`/g)) {
        const bare = token!.trim();
        if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(bare)) continue;
        if (!keys.has(bare) && !notAKey(bare)) unknown.push(`${name}: \`${bare}\``);
      }
    }
    expect(unknown).toEqual([]);
  });

  test("the keys the code adds on its own are in the table too", () => {
    const added = [
      ...Object.keys(DETAIL_KEYS),
      "slow_down_layer_time",
      "override_filament_scarf_seam_setting",
      "seam_slope_type",
      "flush_into_objects",
    ];
    for (const k of added) expect([k, keys.has(k)]).toEqual([k, true]);
  });

  test("a misspelt key in a note would be caught", () => {
    const text = 'Use `iorning_type: "top"` for a smooth top.';
    const m = text.match(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\s*[:=]/);
    expect(m && keys.has(m[1]!)).toBe(false);
  });
});

/**
 * Every setting that names a model says which program runs it, and the
 * settings a CLI runs can be on Claude Code or Codex in any mix.
 *
 * `cliModelRoles` is what the boot check reads. Until 2026-12-18 it looked at
 * the main and sub-agent models only, and two helpers (catch-up summaries,
 * the research planner) had a model written into the source with no setting.
 */
import { describe, expect, test } from "bun:test";
import { roleWarnings } from "../src/boot/loadout-check.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CLI_MODEL_SETTINGS, cliModelRoles } from "../src/model/roles.ts";

/** Settings that name a model neither CLI runs. */
const NOT_A_CLI_MODEL = new Set([
  "security.model_host_access", // not a model name
  "tools.stt_model",
  "tools.local_stt_model",
  "openrouter.default_image_model",
  "openrouter.default_edit_model",
  "openrouter.default_video_model",
  "openrouter.default_audio_model",
  "group_addressing.model",
  "memory_recall.model",
  "skill_suggest.model",
  "topics.model",
  "computer_use.classifier_model",
]);

const defaults = ConfigSchema.parse({
  self: { handles: [] },
  allowlist: { dm: [], groups: [] },
  identity: {},
});

function modelSettings(value: unknown, path: string[] = []): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) =>
    typeof inner === "string" && /model/.test(key)
      ? [[...path, key].join(".")]
      : modelSettings(inner, [...path, key]),
  );
}

describe("model settings", () => {
  test("each one in the schema is known as a CLI's model or as something else's", () => {
    const found = modelSettings(defaults);
    expect(found.length).toBeGreaterThan(15);
    const cli = new Set<string>(CLI_MODEL_SETTINGS);
    expect(found.filter((path) => !cli.has(path) && !NOT_A_CLI_MODEL.has(path))).toEqual([]);
  });

  test("every CLI model setting that has a value is a role the boot check sees", () => {
    const roles = new Set(cliModelRoles(defaults).map((r) => r.setting));
    const get = (path: string) =>
      path
        .split(".")
        .reduce<unknown>((at, key) => (at as Record<string, unknown>)?.[key], defaults);
    for (const path of CLI_MODEL_SETTINGS) {
      if (!get(path)) continue; // empty: it follows another setting
      const [section, key] = path.split(".");
      expect(roles).toContain(`[${section}].${key}`);
    }
  });

  test("a setting's model name alone picks its CLI, each on its own", () => {
    const mixed = ConfigSchema.parse({
      self: { handles: [] },
      allowlist: { dm: [], groups: [] },
      identity: {},
      claude: { model: "gpt-6.3-astra", agent_model: "claude-sonnet-5-5" },
      people_maintainer: { consolidation_model: "gpt-6.3-astra" },
    });
    const backend = Object.fromEntries(cliModelRoles(mixed).map((r) => [r.setting, r.backend]));
    expect(backend["[claude].model"]).toBe("codex");
    expect(backend["[claude].agent_model"]).toBe("claude");
    expect(backend["[people_maintainer].consolidation_model"]).toBe("codex");
    expect(backend["[people_maintainer].model"]).toBe("claude");
  });

  test("a missing CLI is one warning that names every setting needing it", () => {
    const roles = cliModelRoles(
      ConfigSchema.parse({
        self: { handles: [] },
        allowlist: { dm: [], groups: [] },
        identity: {},
        watch: { judge_model: "gpt-6.3-astra" },
        ideation: { model: "gpt-6.3-astra" },
      }),
    );
    const warnings = roleWarnings(roles, (role) =>
      role.backend === "codex" ? "Codex CLI not found" : null,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Codex CLI not found");
    expect(warnings[0]).toContain("[watch].judge_model");
    expect(warnings[0]).toContain("[ideation].model");
    expect(warnings[0]).not.toContain("[claude].model");
  });
});

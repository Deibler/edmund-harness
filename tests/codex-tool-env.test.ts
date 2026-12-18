/**
 * What a tool server is started with, under Codex.
 *
 * Claude hands a tool server the worker's whole environment. Codex hands it
 * HOME, PATH, USER and the names in `HARNESS_MCP_ENV_VARS`, nothing else, and
 * whatever the server starts (a sub-agent's runner, a model call inside a
 * tool) inherits that. A name missing from the list is therefore a setting
 * that silently reads as unset on a Codex model only. Found twice on
 * 2026-12-18: the screen-control server had no environment at all, and
 * EDMUND_HOST_ACCESS was not on the list, so a sub-agent started from a Codex
 * turn ran as "sandboxed" with no shell whatever [security] said.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_MCP_ENV_VARS } from "../src/codex/config.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { toolEnv } from "../src/model/mcp-config.ts";

const root = join(import.meta.dir, "..");
const forwarded = new Set<string>(HARNESS_MCP_ENV_VARS);
/** The harness's own names, and the Claude CLI's tuning that toolEnv sets. */
const OURS = /^(EDMUND_|INSTANT_SHARE_|ENABLE_TOOL_SEARCH$|CLAUDE_CODE_)/;

describe("the environment Codex passes to a harness tool server", () => {
  test("the Codex context limit only comes from the Codex setting", () => {
    for (const tokens of [undefined, 196608]) {
      const config = ConfigSchema.parse({
        self: { handles: [] },
        allowlist: {},
        identity: {},
        claude: { context_window_tokens: 1000000 },
        codex: { context_window_tokens: tokens },
      });
      const env = toolEnv(config, "imessage:dm:+15550100000", "/tmp/none");
      expect(env.EDMUND_CODEX_CONTEXT_WINDOW_TOKENS).toBe(tokens?.toString());
      expect(forwarded.has("EDMUND_CODEX_CONTEXT_WINDOW_TOKENS")).toBe(true);
    }
  });
  test("carries everything the daemon sets for a turn's tools", () => {
    const config = ConfigSchema.parse({
      self: { handles: [] },
      allowlist: { dm: [], groups: [] },
      identity: {},
      claude: { context_window_tokens: 200_000 },
    });
    // What toolEnv sets itself, as against what it passes through from the
    // daemon's own environment (a .env file, the shell that started it).
    const set = Object.entries(toolEnv(config, "imessage:dm:+15555550123", "/tmp/sandbox"))
      .filter(([name, value]) => OURS.test(name) && process.env[name] !== value)
      .map(([name]) => name);
    expect(set).toContain("EDMUND_HOST_ACCESS");
    expect(set.filter((name) => !forwarded.has(name))).toEqual([]);
  });

  test("carries every harness variable the source reads", () => {
    // Read where no tool server, and nothing one starts, ever runs.
    const elsewhere = new Set([
      // The daemon's own trial start (src/main.ts).
      "EDMUND_PREFLIGHT",
      // Set on a runner by whoever launches it (src/ideation/build.ts).
      "EDMUND_SPEND_SUBSYSTEM",
    ]);
    const read = new Map<string, string>();
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules") continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
          for (const [, variable] of readFileSync(path, "utf8").matchAll(
            /\benv\.((?:EDMUND|INSTANT_SHARE)_[A-Z0-9_]+)/g,
          )) {
            read.set(variable!, path.slice(root.length + 1));
          }
        }
      }
    };
    walk(join(root, "src"));
    for (const integration of readdirSync(join(root, "integrations"))) {
      const src = join(root, "integrations", integration, "src");
      try {
        if (statSync(src).isDirectory()) walk(src);
      } catch {
        // An integration with no src folder reads nothing here.
      }
    }
    walk(join(root, "scripts", "agent-runner.ts", ".."));
    expect(read.size).toBeGreaterThan(15);
    const missing = [...read]
      .filter(([variable, path]) => {
        if (forwarded.has(variable) || elsewhere.has(variable)) return false;
        // scripts/: only the sub-agent runner is started from a tool server.
        return !path.startsWith("scripts/") || path === "scripts/agent-runner.ts";
      })
      .map(([variable, path]) => `${variable} (${path})`);
    expect(missing).toEqual([]);
  });
});

/**
 * A background model call written for Claude runs the same on a Codex model.
 *
 * Every such call passes Claude's flags, and the dispatcher translates them
 * when the model's name selects Codex. Run against the real CLI on
 * 2026-12-18, three of the four shapes in use were wrong there and none of
 * them failed: the watch's judge lost its system prompt (it passes
 * `--system-prompt`, and only `--append-system-prompt` was read) and still
 * answered; a call told to look at a picture answered "permission denied";
 * and the ghost tick, which is given no Bash because it reads text other
 * people wrote, had an unrestricted shell.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type CodexOneShotPlan, codexOneShotPlan } from "../src/model/one-shot.ts";

const root = join(import.meta.dir, "..");
const plan = (args: string[], effort?: string): CodexOneShotPlan => {
  const p = codexOneShotPlan(args, effort);
  if ("error" in p) throw new Error(p.error);
  return p;
};
const GHOST_MCP = JSON.stringify({ mcpServers: { ghost: { command: "bun", args: ["x.ts"] } } });

describe("a Claude-style one-shot, on Codex", () => {
  test("the system prompt arrives whichever flag carries it", () => {
    // The watch judge's shape.
    expect(
      plan(["--model", "gpt-9", "--effort", "low", "--system-prompt", "JUDGE"]).systemPrompt,
    ).toBe("JUDGE");
    // The maintainer's.
    expect(
      plan([
        "--model",
        "gpt-9",
        "--permission-mode",
        "bypassPermissions",
        "--append-system-prompt",
        "NOTES",
      ]).systemPrompt,
    ).toBe("NOTES");
  });

  test("a flag with no translation stops the call and is named", () => {
    const refused = codexOneShotPlan(["--model", "gpt-9", "--json-schema", "{}"]);
    expect("error" in refused && refused.error).toContain("--json-schema");
  });

  test("a call with no tool server and no tools can read almost nothing", () => {
    const p = plan(["--model", "gpt-9", "--append-system-prompt", "x"]);
    expect(p.guest).toBe(true);
    expect(p.sandboxed).toBe(false);
  });

  test("a call that names its tools without Bash has no free shell", () => {
    // The ghost tick's shape.
    const p = plan([
      "--model",
      "gpt-9",
      "--mcp-config",
      GHOST_MCP,
      "--strict-mcp-config",
      "--tools",
      "WebSearch,WebFetch,Read,Write,Edit,Glob,Grep,ToolSearch",
      "--max-turns",
      "8",
      "--append-system-prompt",
      "x",
    ]);
    expect(p.guest).toBe(false);
    expect(p.sandboxed).toBe(true);
    expect(p.mcpConfig).toBe(GHOST_MCP);
  });

  test("the shell is open only where the same arguments open it on Claude", () => {
    // A tool server and no tool list: Claude gives every built-in.
    const all = plan(["--model", "gpt-9", "--mcp-config", GHOST_MCP]);
    expect([all.guest, all.sandboxed]).toEqual([false, false]);
    const named = plan(["--model", "gpt-9", "--tools", "Read Bash"]);
    expect([named.guest, named.sandboxed]).toEqual([false, false]);
    // Read alone, the image checks' shape: no shell at all.
    const read = plan(["--model", "gpt-9", "--tools", "Read"]);
    expect([read.guest, read.sandboxed]).toEqual([true, false]);
  });

  test("effort is the call's own, else the background setting, else medium", () => {
    expect(plan(["--model", "gpt-9", "--effort", "low"], "high").effort).toBe("low");
    expect(plan(["--model", "gpt-9"], "high").effort).toBe("high");
    expect(plan(["--model", "gpt-9"], undefined).effort).toBe("medium");
  });
});

/** Every source file under these, tests and fixtures left out. */
function sources(...folders: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "test" || name === "tests") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(path);
    }
  };
  for (const folder of folders) walk(join(root, folder));
  return out;
}

describe("the calls in the source", () => {
  const files = sources("src", "integrations", "scripts").map((path) => ({
    path: path.slice(root.length + 1),
    text: readFileSync(path, "utf8"),
  }));

  test("every flag a caller passes has a translation", () => {
    const callers = files.filter(
      (f) => /model\/one-shot\.ts"/.test(f.text) && f.path !== "src/model/one-shot.ts",
    );
    expect(callers.length).toBeGreaterThan(8);
    const untranslated: string[] = [];
    let seen = 0;
    for (const f of callers) {
      // The flags inside an `args: [ … ]` list, which is what a call passes.
      for (const [, list] of f.text.matchAll(/\bargs:\s*\[([\s\S]*?)\]/g)) {
        for (const [, flag] of list!.matchAll(/"(--[a-z][a-z-]+)"/g)) {
          seen++;
          const asValue = codexOneShotPlan([flag!, "x"]);
          const asSwitch = codexOneShotPlan([flag!]);
          if ("error" in asValue && "error" in asSwitch) untranslated.push(`${f.path}: ${flag}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(30);
    expect(untranslated).toEqual([]);
  });

  test("only the Claude CLI's own canary calls Claude directly", () => {
    // blind_check and the printer's plate check did, with [claude].agent_model
    // as the model: set that to a Codex model and the Claude CLI was handed
    // a name it does not know.
    const direct = files
      .filter((f) => /\brunClaudeOneShot\(/.test(f.text))
      .map((f) => f.path)
      .sort();
    expect(direct).toEqual([
      "src/claude/cli-canary.ts",
      "src/claude/one-shot.ts",
      "src/model/one-shot.ts",
    ]);
  });

  test("a call that points at a picture names it for a model that cannot open files", () => {
    for (const path of [
      "src/mcp/tools/blind-check.ts",
      "integrations/printer/src/platecheck.ts",
      "src/channels/catch-up.ts",
    ]) {
      const text = files.find((f) => f.path === path)!.text;
      expect(text).toContain('"--tools"');
      expect(text).toMatch(/\bimages:/);
    }
  });
});

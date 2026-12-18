/**
 * The boot self-check names a bad [claude].agent_model. Ten sub-agents once
 * failed at start on a dotted "claude-sonnet-5.5", each failure reaching the
 * parent turn one at a time; the check validated only the main model.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkLoadout } from "../src/boot/loadout-check.ts";

// Only the model-name check: whether a claude binary is installed varies by
// machine (CI has none).
const agentWarnings = (agentModel?: string) =>
  checkLoadout(undefined, agentModel).warnings.filter((w) =>
    w.includes("cannot start a sub-agent"),
  );

describe("the boot loadout check", () => {
  test("a malformed agent_model is reported at boot", () => {
    const [warning] = agentWarnings("claude-sonnet-5.5");
    expect(warning).toContain('"claude-sonnet-5.5" cannot start a sub-agent');
    expect(warning).toContain('"claude-sonnet-5-5"');
    expect(agentWarnings(" ")).toHaveLength(1);
  });

  test("a well-formed one is not", () => {
    expect(agentWarnings("claude-sonnet-5")).toEqual([]);
    expect(agentWarnings(undefined)).toEqual([]);
  });

  test("the daemon passes it", () => {
    const main = readFileSync(join(import.meta.dir, "../src/main.ts"), "utf8");
    // The main and sub-agent models, and every other setting a CLI runs.
    expect(main).toMatch(
      /checkLoadout\(\s*config\.claude\.model,\s*config\.claude\.agent_model,\s*cliModelRoles\(config\),?\s*\)/,
    );
  });
});

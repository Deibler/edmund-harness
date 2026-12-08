/**
 * The Grok CLI as a sub-agent engine (manifest `agent_engine`).
 *
 * A Grok agent is an ordinary agents.db row whose engine is "grok-cli": the
 * same detached runner, reaper, resume, cancel, inbox and completion wake-up
 * as any agent (scripts/agent-runner.ts). The runner asks this module which
 * executable to run, with what flags and environment, and hands it every
 * event so the files Grok generated can be collected when the run ends.
 */

import type { AgentEngineContract } from "../../src/integrations/contracts.ts";
import { grokCliConfig } from "./config.ts";
import {
  NO_SHELL,
  archiveGrokMedia,
  buildGrokArgs,
  generatedMediaPath,
  grokBrief,
  grokCliProblem,
  grokEnv,
  grokExecutable,
} from "./src/cli.ts";

export const agentEngine: AgentEngineContract = {
  problem(config) {
    const cfg = grokCliConfig(config);
    if (!cfg.enabled)
      return "the Grok CLI integration is switched off ([grok_cli] enabled = false)";
    return grokCliProblem(cfg.bin);
  },

  maxConcurrent: (config) => grokCliConfig(config).max_concurrent,

  brief: (input) => grokBrief(input),

  prepareRun({ config, workspace, brief, hostAccess }) {
    const cfg = grokCliConfig(config);
    const executable = grokExecutable(cfg.bin);
    const generated: string[] = [];
    let archived: string[] | null = null;
    return {
      executable,
      cwd: workspace,
      model: cfg.model ?? "grok",
      args: (resumeSession) =>
        buildGrokArgs({
          rules: brief,
          maxTurns: cfg.max_turns,
          model: cfg.model,
          resumeSession,
          sandboxed: hostAccess !== "full",
          disallowed: hostAccess === "full" ? [] : NO_SHELL,
        }),
      env: (base, extra) => grokEnv(base, extra),
      observe(event) {
        const path = generatedMediaPath(event);
        if (path) generated.push(path);
      },
      collectFiles() {
        archived ??= archiveGrokMedia(generated, workspace);
        return archived;
      },
    };
  },
};

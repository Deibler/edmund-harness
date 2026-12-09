/**
 * The Grok CLI as a sub-agent engine (manifest `agent_engine`).
 *
 * A Grok agent is an ordinary agents.db row whose engine is "grok-cli": the
 * same detached runner, reaper, resume, cancel, inbox and completion wake-up
 * as any agent (scripts/agent-runner.ts). The runner asks this module which
 * executable to run, with what flags and environment, and hands it every
 * event so the files Grok generated can be collected when the run ends and
 * its steps noted for grok_progress.
 */

import type { AgentEngineContract } from "../../src/integrations/contracts.ts";
import { grokCliConfig } from "./config.ts";
import {
  NO_SHELL,
  archiveGrokMedia,
  briefAccess,
  buildGrokArgs,
  generatedMediaPath,
  grokBrief,
  grokCliProblem,
  grokEnv,
  grokExecutable,
} from "./src/cli.ts";
import { describeStep, recordStep } from "./src/progress.ts";

export const agentEngine: AgentEngineContract = {
  problem(config) {
    const cfg = grokCliConfig(config);
    if (!cfg.enabled)
      return "the Grok CLI integration is switched off ([grok_cli] enabled = false)";
    return grokCliProblem(cfg.bin);
  },

  maxConcurrent: (config) => grokCliConfig(config).max_concurrent,

  brief: (input) => grokBrief(input),

  prepareRun({ config, agentSandbox, workspace, brief, hostAccess }) {
    const cfg = grokCliConfig(config);
    const executable = grokExecutable(cfg.bin);
    const generated: string[] = [];
    let archived: string[] | null = null;
    // Fixed by the brief, so a resume runs the way the first run did.
    const access = briefAccess(brief);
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
          access,
          disallowed: access === "workspace" && hostAccess !== "full" ? NO_SHELL : [],
        }),
      env: (base, extra) => grokEnv(base, extra),
      observe(event) {
        const path = generatedMediaPath(event);
        if (path) generated.push(path);
        // What it is doing, in words, for grok_progress (src/progress.ts).
        const step = describeStep(event);
        if (step) recordStep(agentSandbox, step);
      },
      collectFiles() {
        archived ??= archiveGrokMedia(generated, workspace);
        return archived;
      },
    };
  },
};

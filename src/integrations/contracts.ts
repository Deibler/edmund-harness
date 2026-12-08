/**
 * Type contracts for optional integrations.
 *
 * Core needs the *shape* of a few integration exports to call them, but must
 * not import the integration itself — that would make an optional package a
 * build dependency. These declarations live core-side so `src/` compiles
 * whether or not any integration directory is present.
 *
 * The cost is that a contract can drift from its implementation without the
 * compiler noticing. Two things bound that: the manifests name the exports
 * (so a rename is visible in review), and the registry logs loudly at runtime
 * when a declared export is missing.
 *
 * Keep this file tiny. A growing contract surface means core is leaning on
 * integrations too hard — the fix is to move the logic behind a narrower seam,
 * not to add another type here.
 */

import type { Config } from "../config/config.ts";

/**
 * `mirrorEnvelopeBlock` from the mirror integration. Returns the channel
 * guidance block (component catalog + live glass inventory) appended to a
 * mirror turn's envelope. Absent integration ⇒ no block, and no mirror
 * sessions exist to need one.
 */
export type MirrorEnvelopeBlockFn = (config: Config) => string;

/**
 * `screenScope` from the kitchen integration: the shared notes a session's
 * household owns (its grocery list) and every other household's, by title.
 * Screen control edits only the first and never the second. Absent
 * integration ⇒ no household lists exist, so both are empty.
 */
export type ScreenScopeFn = (
  sessionKey: string,
  config: Config,
) => { own: string[]; others: string[] } | Promise<{ own: string[]; others: string[] }>;

/**
 * `agentEngine` from an integration whose manifest declares `agent_engine`:
 * another CLI that runs sub-agents (the Grok CLI). Core keeps the agent's row,
 * the runner, the reaper, resume, cancel and the completion wake-up; the
 * engine says how its CLI is run and what a run left behind. Resolved by
 * src/integrations/engines.ts. Absent integration ⇒ the engine is not offered,
 * and a run already recorded on it fails with a note saying so.
 */
export type AgentEngineContract = {
  /** Why a new run cannot start now (not installed, not signed in), or null. */
  problem(config: Config): string | null;
  /** How many runs of this engine may be active at once. */
  maxConcurrent(config: Config): number;
  /**
   * The standing rules for a run, written to the agent's brief.md: who it
   * works for, where it works, and the skill playbooks tied to its task.
   */
  brief(input: AgentEngineBriefInput): string;
  /** One run of the engine's CLI, prepared by the agent runner. */
  prepareRun(input: AgentEngineRunInput): AgentEngineRun;
};

type AgentEngineBriefInput = {
  /** The conversation's folder, where the engine works. */
  workspace: string;
  skills: ReadonlyArray<{ name: string; dir: string; body: string }>;
  referenceImages: readonly string[];
};

type AgentEngineRunInput = {
  config: Config;
  /** The agent's own folder (brief.md, result.md, agent.log). */
  agentSandbox: string;
  /** The conversation's folder. */
  workspace: string;
  /** brief.md, or the engine's default brief when there is none. */
  brief: string;
  /** False when the harness runs model tools without host access. */
  hostAccess: "full" | "sandboxed";
};

export type AgentEngineRun = {
  executable: string;
  /** Where the CLI runs. */
  cwd: string;
  /** The model named for the spend ledger until the CLI reports its own. */
  model: string;
  /** Flags for one run; with a session, carrying that conversation on. The
   *  prompt goes on stdin. */
  args(resumeSession?: string): string[];
  /** The CLI's whole environment, built from the runner's. */
  env(
    base: Readonly<Record<string, string | undefined>>,
    extra: Readonly<Record<string, string>>,
  ): Record<string, string>;
  /** Every parsed stdout event, for what the run generates. */
  observe(event: unknown): void;
  /** What the run left for the conversation, once it is over: absolute paths.
   *  Called once per run; calling again returns the same list. */
  collectFiles(): string[];
};

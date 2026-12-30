import type { Config } from "../config/config.ts";
import * as intSettings from "../integrations/settings.ts";
import { type ModelBackend, backendForModel } from "./backend.ts";

export type ModelRole = {
  /** The setting, as written in config.toml. */
  setting: string;
  model: string;
  backend: ModelBackend;
};

/**
 * Every setting that names a model one of the two CLIs runs, with the CLI
 * its name selects. Each is chosen on its own: the main model, sub-agents,
 * calls, and every background pass can be on Claude Code or on Codex in any
 * mix. A setting left empty follows another and is not listed.
 *
 * Settings that name a model something else runs (OpenRouter, speech,
 * embeddings) are not here; `tests/model-roles.test.ts` holds the two lists
 * to the config schema, so a new model setting has to be put in one.
 */
export function cliModelRoles(config: Config): ModelRole[] {
  const named: Array<[string, string | undefined]> = [
    ["[claude].model", config.claude.model],
    ["[claude].agent_model", config.claude.agent_model],
    ["[claude].background_model", config.claude.background_model],
    ["[facetime].model", config.facetime?.model],
    ["[watch].judge_model", config.watch?.judge_model],
    ["[brown_nose].ghost_model", config.brown_nose?.ghost_model],
    ["[brown_nose].prescreen_model", config.brown_nose?.prescreen_model],
    ["[people_maintainer].model", config.people_maintainer?.model],
    ["[people_maintainer].consolidation_model", config.people_maintainer?.consolidation_model],
    ["[ideation].model", config.ideation?.model],
    ["[evals].judge_model", config.evals?.judge_model],
    ["[evals].probe_model", config.evals?.probe_model],
    ["[skill_curator].model", config.skill_curator?.model],
    ["[webchat].words_model", config.webchat?.words_model],
    ["[web_search].openai_model", config.web_search?.openai_model],
    ["[web_search].claude_model", config.web_search?.claude_model],
    ["[mirror].model", intSettings.mirror(config).model],
  ];
  return named
    .filter((entry): entry is [string, string] => Boolean(entry[1]?.trim()))
    .map(([setting, model]) => ({ setting, model, backend: backendForModel(model) }));
}

/** Config paths that hold a model name a CLI runs, for the schema check. */
export const CLI_MODEL_SETTINGS = [
  "claude.model",
  "claude.agent_model",
  "claude.background_model",
  "facetime.model",
  "watch.judge_model",
  "brown_nose.ghost_model",
  "brown_nose.prescreen_model",
  "people_maintainer.model",
  "people_maintainer.consolidation_model",
  "ideation.model",
  "evals.judge_model",
  "evals.probe_model",
  "skill_curator.model",
  "webchat.words_model",
  "web_search.openai_model",
  "web_search.claude_model",
] as const;

/** The models set here that run on Codex, as one phrase for a message. */
export function planModelName(config: Config): string {
  const names = cliModelRoles(config)
    .filter((role) => role.backend === "codex")
    .map((role) => role.model);
  return [...new Set(names)].join(", ") || "none set";
}

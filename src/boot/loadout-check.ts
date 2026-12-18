import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentModelProblem } from "../agents/spawn.ts";
import { codexCompatibilityWarning } from "../codex/executable.ts";
import { backendForModel } from "../model/backend.ts";
import { findBin } from "../model/mcp-config.ts";
import { PERSONA_DIR } from "../model/persona.ts";
import type { ModelRole } from "../model/roles.ts";
import { skillDirectories } from "../skills/paths.ts";

/**
 * Startup self-check: verify the persona/* and skills/* directories the
 * daemon expects to inject into Claude are actually readable. Called once
 * from main.ts at boot so missing files show up in logs/daemon.log before
 * the first iMessage turn runs — otherwise the failure is silent (the
 * prompt gets assembled with empty sections and Edmund just behaves oddly).
 *
 * Intentionally does NOT mutate anything. Pure diagnostic.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILLS_ROOT = join(REPO_ROOT, "skills");

type PersonaReport = {
  dir: string;
  files: Array<{ name: string; ok: boolean; bytes: number }>;
  personCount: number;
};

type SkillsReport = {
  dir: string;
  total: number;
  missing: string[];
  names: string[];
};

export type LoadoutReport = {
  persona: PersonaReport;
  skills: SkillsReport;
  warnings: string[];
};

function backendWarning(model: string, label: string): string | null {
  if (backendForModel(model) === "codex") {
    const warning = codexCompatibilityWarning();
    return warning ? `${warning} for ${label} ${JSON.stringify(model)}` : null;
  }
  return findBin("claude") ? null : `claude CLI not found for ${label} ${JSON.stringify(model)}`;
}

/**
 * One warning for each CLI that is missing or too old, naming every setting
 * that needs it. Only the main and sub-agent models were checked until
 * 2026-12-18, so a judge or a maintainer set to a model whose CLI was absent
 * failed at each call instead of saying so once at start.
 */
export function roleWarnings(
  roles: readonly ModelRole[],
  problemFor: (role: ModelRole) => string | null = (role) =>
    role.backend === "codex"
      ? codexCompatibilityWarning()
      : findBin("claude")
        ? null
        : "claude CLI not found",
): string[] {
  const settingsByProblem = new Map<string, string[]>();
  for (const role of roles) {
    const problem = problemFor(role);
    if (!problem) continue;
    settingsByProblem.set(problem, [...(settingsByProblem.get(problem) ?? []), role.setting]);
  }
  return [...settingsByProblem].map(
    ([problem, settings]) => `${problem}; needed by ${settings.join(", ")}`,
  );
}

/** `agentModel` is [claude].agent_model. A bad one used to surface only when
 *  each spawn_agent failed in turn; at boot it is one line in the log.
 *  `roles` is every other setting that names a CLI's model (cliModelRoles). */
export function checkLoadout(
  model?: string,
  agentModel?: string,
  roles: readonly ModelRole[] = [],
): LoadoutReport {
  const warnings: string[] = [];

  if (model) {
    const warning = backendWarning(model, "configured model");
    if (warning) warnings.push(warning);
  }
  if (agentModel !== undefined) {
    const problem = agentModelProblem(agentModel);
    const warning = problem
      ? `[claude].agent_model ${JSON.stringify(agentModel)} cannot start a sub-agent: ${problem}`
      : backendWarning(agentModel, "[claude].agent_model");
    if (warning) warnings.push(warning);
  }
  // The two above have their own lines; the rest share one per missing CLI.
  warnings.push(
    ...roleWarnings(
      roles.filter((r) => r.setting !== "[claude].model" && r.setting !== "[claude].agent_model"),
    ),
  );

  const personaFiles = ["IDENTITY.md", "SOUL.md", "AGENTS.md"].map((name) => {
    const p = join(PERSONA_DIR, name);
    const ok = existsSync(p);
    const bytes = ok ? statSync(p).size : 0;
    if (!ok) warnings.push(`persona file missing: ${p}`);
    else if (bytes === 0) warnings.push(`persona file empty: ${p}`);
    return { name, ok, bytes };
  });
  const peopleDir = join(PERSONA_DIR, "people");
  const personCount = existsSync(peopleDir)
    ? readdirSync(peopleDir).filter((f) => f.endsWith(".md")).length
    : 0;

  const skillsNames: string[] = [];
  const missing: string[] = [];
  if (!existsSync(SKILLS_ROOT)) {
    warnings.push(`skills dir missing: ${SKILLS_ROOT}`);
  } else {
    for (const { name, dir } of skillDirectories(SKILLS_ROOT)) {
      const manifest = join(dir, "SKILL.md");
      if (existsSync(manifest)) skillsNames.push(name);
      else missing.push(name);
    }
    if (skillsNames.length === 0) warnings.push(`skills dir has no SKILL.md files: ${SKILLS_ROOT}`);
    if (missing.length > 0) {
      warnings.push(`skills without SKILL.md (invisible to list_skills): ${missing.join(", ")}`);
    }
  }

  // MCP tool-schema deferral: Claude Code defers MCP schemas behind
  // ToolSearch by default, which keeps ~125 tools' worth of definitions
  // (~40k+ tokens measured for the full loadout) out of every context
  // window. Workers inherit the daemon's env (see directClaudeEnv), so
  // either of these variables leaking in from a shell or the LaunchAgent
  // plist silently re-inflates every session. Warn loudly at boot.
  if (process.env.ENABLE_TOOL_SEARCH === "false") {
    warnings.push(
      "ENABLE_TOOL_SEARCH=false is set — MCP tool schemas load eagerly, adding ~40k+ tokens to every worker context. Unset it unless deliberate.",
    );
  }
  if (process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS) {
    warnings.push(
      "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS is set — this disables MCP tool-schema deferral (tool search), adding ~40k+ tokens to every worker context.",
    );
  }

  return {
    persona: { dir: PERSONA_DIR, files: personaFiles, personCount },
    skills: { dir: SKILLS_ROOT, total: skillsNames.length, missing, names: skillsNames },
    warnings,
  };
}

export function formatLoadoutReport(r: LoadoutReport): string {
  // Single-line summary on the happy path. Previously emitted one line per
  // persona file + per skill list = 8+ lines on every boot. Now: one line
  // with counts and an "ok" tag; only break out detail when something is
  // missing or warnings fire (those NEED to be visible).
  const personaOk = r.persona.files.filter((f) => f.ok).length;
  const personaTotal = r.persona.files.length;
  const missingPersona = r.persona.files.filter((f) => !f.ok).map((f) => f.name);
  const summary =
    `[loadout] persona=${personaOk}/${personaTotal} people=${r.persona.personCount} ` +
    `skills=${r.skills.total}${r.skills.missing.length > 0 ? `(${r.skills.missing.length} missing SKILL.md)` : ""}`;
  const lines: string[] = [summary];
  // Anomalies — only logged when they actually exist.
  if (missingPersona.length > 0) {
    lines.push(`[loadout] ✗ missing persona files: ${missingPersona.join(", ")}`);
  }
  // Whole directory absent is the fresh-clone case: persona/ is gitignored, so
  // a new checkout has none. The harness still runs — it just has no identity,
  // no venue rules, and no memory, which is invisible unless we say it here.
  if (personaOk === 0) {
    lines.push(
      "[loadout] ✗ NO PERSONA LOADED — the assistant has no identity, venue rules, or memory.",
    );
    lines.push("[loadout]   fix: cp -r persona.example persona   (then edit persona/IDENTITY.md)");
  }
  if (r.skills.missing.length > 0) {
    lines.push(`[loadout] ✗ skills without SKILL.md: ${r.skills.missing.join(", ")}`);
  }
  for (const w of r.warnings) lines.push(`[loadout] WARN ${w}`);
  return lines.join("\n");
}

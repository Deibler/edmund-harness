import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Config } from "../config/config.ts";
import { hostAccess } from "../security/policy.ts";

/**
 * The skills of the configured Claude Code plugins (`[claude] plugin_dirs`),
 * as skills of this harness.
 *
 * The CLI lists every skill of every plugin, and a dozen of its own for
 * working on code, at the start of each conversation and again after each
 * compaction. Measured 2026-12-29: 19,227 characters, 6,900 tokens, in every
 * chat and every sub-agent, for a tool used 10 times in 62,830 calls. A skill
 * opened through it is also put back whole after every compaction, up to
 * 20,000 characters each: 20,600 tokens in one conversation. So the CLI's
 * Skill tool is off (`disallowedBuiltinTools`), and a plugin is reached the way
 * every other skill is: a line in the index, the matcher, `read_skill`.
 */
export type PluginSkill = {
  name: string;
  dir: string;
  /** Named in the index. A plugin with a skill of its own name is entered
   *  through that one, which says when to read the others. */
  listed: boolean;
  /** What the plugin says it is, from its manifest. */
  plugin: string;
};

export function pluginSkills(config: Config): PluginSkill[] {
  // They do their work through the shell (see `pluginDirArgs`).
  if (hostAccess(config) !== "full") return [];
  const out: PluginSkill[] = [];
  for (const root of config.claude?.plugin_dirs ?? []) {
    const skills = join(root, "skills");
    if (!existsSync(skills)) continue;
    const { name: plugin, description } = manifestOf(root);
    const names = readdirSync(skills)
      .filter((n) => existsSync(join(skills, n, "SKILL.md")))
      .sort();
    const entry = names.includes(plugin);
    for (const name of names) {
      out.push({
        name,
        dir: join(skills, name),
        listed: entry ? name === plugin : true,
        plugin: description,
      });
    }
  }
  return out;
}

function manifestOf(root: string): { name: string; description: string } {
  try {
    const m = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
    return {
      name: typeof m.name === "string" ? m.name : basename(root),
      description: typeof m.description === "string" ? m.description : "",
    };
  } catch {
    return { name: basename(root), description: "" };
  }
}

/**
 * What a plugin's skill needs said beside it: it was written for a CLI that
 * loads its neighbours by name.
 */
export function pluginSkillFooter(dir: string): string {
  return `\n\n---\nThis skill is in ${dir}. Where it says to load, run or invoke another skill (\`/name\`), call \`read_skill("name")\`, or read ${join(dirname(dir), "<name>", "SKILL.md")}. Paths it gives are relative to its own folder.\n`;
}

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../config/config.ts";
import { unavailableIntegrationSkills } from "../integrations/host.ts";
import { skillVisibleTo } from "./author.ts";
import { type InstallRecord, readDb } from "./installer.ts";
import { skillDirectories } from "./paths.ts";
import { pluginSkills } from "./plugins.ts";
import { type SkillGroup, skillGroupOf } from "./provenance.ts";

/**
 * Which skills a conversation has: the one answer to that question.
 *
 * `list_skills` used to work this out inside its handler. Anything else that
 * names skills to the model (an index in the prompt, a note beside a tool's
 * result) has to apply the same rules, or a skill written in one chat is
 * named in another, and a skill whose integration is switched off is offered
 * with no tools behind it. So the rules are here, once: a skill is visible
 * unless its record is disabled, it belongs to another conversation, or the
 * integration that owns it is absent or off.
 */

/**
 * The skills folder. Anchored to this file, not to the working directory: a
 * tool server is started with its conversation's sandbox as cwd, where a
 * relative `skills/` finds nothing.
 */
export const SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");

/**
 * The file the model reads for a skill. A gitignored `SKILL.local.md` beside
 * the tracked `SKILL.md` wins: it is where a deployment keeps the real names,
 * places and household detail that the publishable version cannot carry.
 * Publishing and editing still act on `SKILL.md`; the overlay is read only.
 */
export function skillManifestPath(dir: string): string {
  const local = join(dir, "SKILL.local.md");
  return existsSync(local) ? local : join(dir, "SKILL.md");
}

/**
 * One value from the frontmatter, the block between the two `---` lines that
 * open a manifest.
 */
function frontmatterValue(md: string, key: string): string | null {
  const fm = md.match(/^---\n([\s\S]*?)\n---/);
  if (!fm?.[1]) return null;
  const lines = fm[1].split("\n");
  const at = lines.findIndex((l) => l.trim().toLowerCase().startsWith(`${key}:`));
  if (at === -1) return null;
  const value = lines[at]!.replace(/^[^:]*:\s*/, "").trim();
  // `key: >` and the indented lines under it: how a plugin's skills write a
  // long description.
  if (/^[>|][+-]?$/.test(value)) {
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => l.trim() && !/^\s/.test(l));
    const block = (end === -1 ? rest : rest.slice(0, end)).map((l) => l.trim());
    return block.filter(Boolean).join(" ") || null;
  }
  return value.replace(/^["']|["']$/g, "") || null;
}

export type SkillOnDisk = {
  name: string;
  /** The catalogue's line: what the skill does. */
  description: string;
  /** Optional `when:` from the frontmatter: one short line on when to reach for it. */
  when: string | null;
  dir: string;
};

/** Every skill folder that has a manifest, by name. No visibility applied. */
export function listSkills(skillsRoot = SKILLS_ROOT): SkillOnDisk[] {
  const out: SkillOnDisk[] = [];
  for (const { name, dir } of skillDirectories(skillsRoot)) {
    const manifest = skillManifestPath(dir);
    if (!existsSync(manifest)) continue;
    const md = readFileSync(manifest, "utf8");
    // An overlay shadows the tracked manifest whole. One written without a
    // `when` line would lose the tracked one in silence, so that line alone
    // is looked for in both.
    const tracked = join(dir, "SKILL.md");
    const when =
      frontmatterValue(md, "when") ??
      (manifest !== tracked && existsSync(tracked)
        ? frontmatterValue(readFileSync(tracked, "utf8"), "when")
        : null);
    out.push({
      name,
      description: frontmatterValue(md, "description") ?? "(no description)",
      when,
      dir,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export type CatalogSkill = SkillOnDisk & {
  /** Its install record; none for a skill that ships with the harness. */
  record: InstallRecord | undefined;
  /** Where it came from, as this conversation sees it. */
  group: SkillGroup;
};

/** Where the install records are kept. */
function installedDbPath(config: Config, dataDir: string): string {
  return resolve(dataDir, "state", config.skills_marketplace.installed_db);
}

/** The skills this conversation may be told about, sorted by name. */
export function visibleSkills(input: {
  config: Config;
  dataDir: string;
  sessionKey: string;
  skillsRoot?: string;
}): CatalogSkill[] {
  const db = readDb(installedDbPath(input.config, input.dataDir));
  // Skills owned by an integration that is absent or switched off vanish
  // too, so the model never routes work at tools it cannot call. The
  // ownership comes from each manifest's `instructions.skills`.
  const hidden = unavailableIntegrationSkills(input.config);
  const out: CatalogSkill[] = [];
  for (const skill of listSkills(input.skillsRoot)) {
    const record = db.skills[skill.name];
    if (!skillVisibleTo(record, input.sessionKey) || hidden.has(skill.name)) continue;
    out.push({ ...skill, record, group: skillGroupOf(record, input.sessionKey) });
  }
  for (const s of pluginSkills(input.config)) {
    if (!s.listed || out.some((o) => o.name === s.name)) continue;
    const md = readFileSync(join(s.dir, "SKILL.md"), "utf8");
    // The plugin's own line first: it says what the plugin is for, where its
    // entry skill says how to begin, and the index shows only the start.
    const about = [s.plugin, frontmatterValue(md, "description")].filter(Boolean).join(" ");
    out.push({
      name: s.name,
      description: about || "(no description)",
      when: frontmatterValue(md, "when"),
      dir: s.dir,
      record: undefined,
      group: "system",
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

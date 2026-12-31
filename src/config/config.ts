import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { checkPromptSections } from "./audiences.ts";
import { unknownKeys } from "./keys.ts";
import { channels } from "./schema/channels.ts";
import { conversation } from "./schema/conversation.ts";
import { host } from "./schema/host.ts";
import { integrations } from "./schema/integrations.ts";
import { memory } from "./schema/memory.ts";
import { models } from "./schema/models.ts";
import { outreach } from "./schema/outreach.ts";
import { people } from "./schema/people.ts";
import { skills } from "./schema/skills.ts";
import { tools } from "./schema/tools.ts";

/**
 * Everything config.toml may say, one file of `schema/` for each subject.
 * Where a section stands in the file and what the operator is told about it
 * is in layout.ts.
 */
export const ConfigSchema = z.object({
  ...people,
  ...models,
  ...conversation,
  ...outreach,
  ...memory,
  ...channels,
  ...skills,
  ...tools,
  ...integrations,
  ...host,
});

export type Config = z.infer<typeof ConfigSchema>;

function expandHome(p: string): string {
  return p.startsWith("~") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

/** config.toml as it is written, before the schema fills in or drops anything. */
function readConfigFile(resolved: string): unknown {
  if (!existsSync(resolved)) {
    throw new Error(`config not found at ${resolved} — copy config.example.toml to config.toml`);
  }
  return parseToml(readFileSync(resolved, "utf8"));
}

/** What config.toml sets that nothing reads. An integration's own table is looked at where it is read (integrations/section.ts). */
export function unreadConfigKeys(path = "./config.toml"): string[] {
  return unknownKeys(readConfigFile(resolve(path)), ConfigSchema);
}

export function loadConfig(path = "./config.toml"): Config {
  const resolved = resolve(path);
  const parsed = ConfigSchema.parse(readConfigFile(resolved));
  // Relative paths resolve against the config file's folder, never the
  // working directory: a tool process runs in its chat's sandbox, so `./data`
  // read from there named a folder inside the sandbox. Generated media were
  // indexed into nine throwaway recall files there, and tool-side
  // transcription never found the local model (2026-12-05).
  parsed.paths.chat_db = resolveConfigPath(parsed.paths.chat_db, dirname(resolved));
  parsed.paths.data_dir = resolveConfigPath(parsed.paths.data_dir, dirname(resolved));
  validateGuestCampaignContexts(parsed, dirname(resolved));
  checkPromptSections(parsed);
  parsed.claude.plugin_dirs = resolvePluginDirs(parsed.claude.plugin_dirs, dirname(resolved));
  return parsed;
}

/** A path from the config file, absolute: `~` is home, anything else
 *  relative is taken from the config file's folder. */
export function resolveConfigPath(p: string, baseDir: string): string {
  return p.startsWith("~") ? expandHome(p) : resolve(baseDir, p);
}

/**
 * Absolute plugin directories, checked at boot: a typo here would otherwise
 * surface as every Claude turn failing, or a plugin silently missing.
 */
export function resolvePluginDirs(dirs: string[], baseDir: string): string[] {
  return dirs.map((dir) => {
    const abs = dir.startsWith("~") ? expandHome(dir) : resolve(baseDir, dir);
    if (!existsSync(join(abs, ".claude-plugin", "plugin.json"))) {
      throw new Error(`[claude] plugin_dirs: no .claude-plugin/plugin.json in ${abs}`);
    }
    return abs;
  });
}

/**
 * Fail the boot, not the first guest turn: every campaign's context file must
 * exist and be readable at load time. Relative paths resolve against the
 * config file's directory — NOT cwd, which for MCP subprocesses is the
 * per-session sandbox — and are rewritten absolute so every later reader
 * agrees on the file. Separate from the zod schema so tests can build
 * configs without touching the filesystem; loadConfig always runs it.
 */
export function validateGuestCampaignContexts(config: Config, baseDir: string): void {
  for (const c of config.guest_campaigns) {
    const contextPath = c.context.startsWith("~")
      ? expandHome(c.context)
      : resolve(baseDir, c.context);
    try {
      readFileSync(contextPath, "utf8");
    } catch (err) {
      throw new Error(
        `guest campaign "${c.label}": context file ${contextPath} is not readable (${(err as Error).message})`,
      );
    }
    c.context = contextPath;
  }
}

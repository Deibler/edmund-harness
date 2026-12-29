/**
 * A Claude Code plugin's skills are read the way every other skill is.
 *
 * The CLI's own skill tool is off, because the list it brings cost 6,900 tokens
 * in every chat. So a plugin has to be in the harness's list, or nothing says
 * it is there: one line, for the skill it is entered through, and the rest
 * readable by name once that one points at them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { loadSkill } from "../src/mcp/tools/skills.ts";
import { visibleSkills } from "../src/skills/catalog.ts";
import { skillIndexFor } from "../src/skills/index-text.ts";
import { pluginSkills } from "../src/skills/plugins.ts";

const KEY = "imessage:dm:+15550100001";
let root: string;
let dataDir: string;
let skillsRoot: string;

function plugin(name: string, description: string, skills: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, description }));
  for (const [skill, md] of Object.entries(skills)) {
    mkdirSync(join(dir, "skills", skill), { recursive: true });
    writeFileSync(join(dir, "skills", skill, "SKILL.md"), md);
  }
  return dir;
}

let film: string;
let loose: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "plugin-skills-"));
  dataDir = join(root, "data");
  skillsRoot = join(root, "skills");
  mkdirSync(join(dataDir, "state"), { recursive: true });
  mkdirSync(skillsRoot);
  film = plugin("filmkit", "Write HTML, render video.", {
    filmkit:
      "---\nname: filmkit\ndescription: >\n  Read this first for any\n  film.\nlicense: MIT\n---\nThen load `/captions`.",
    captions: "---\nname: captions\ndescription: Captions for a clip.\n---\nHow captions are set.",
  });
  loose = plugin("loose", "Two unrelated things.", {
    one: "---\ndescription: The first.\n---\n1",
    two: "---\ndescription: The second.\n---\n2",
  });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function config(access: "full" | "sandboxed" = "full", dirs = [film, loose]) {
  return ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { chat_db: "/nonexistent/chat.db" },
    claude: { plugin_dirs: dirs },
    security: { model_host_access: access },
  });
}

const ctx = (access: "full" | "sandboxed" = "full") =>
  ({
    config: config(access),
    dataDir,
    sessionKey: KEY,
    sandboxPath: dataDir,
    chatGuids: [],
    contacts: {},
  }) as unknown as ToolContext;

describe("a plugin's skills", () => {
  test("are listed through the one they are entered by, or each when there is none", () => {
    const names = visibleSkills({ config: config(), dataDir, sessionKey: KEY, skillsRoot }).map(
      (s) => s.name,
    );
    expect(names).toEqual(["filmkit", "one", "two"]);
  });

  test("the line says what the plugin is for", () => {
    const index = skillIndexFor({ config: config(), dataDir, sessionKey: KEY, skillsRoot });
    expect(index).toContain(
      "• filmkit — Write HTML, render video. Read this first for any film.\n",
    );
  });

  test("are not offered to a conversation without a shell", () => {
    expect(pluginSkills(config("sandboxed"))).toEqual([]);
    expect(loadSkill(ctx("sandboxed"), "filmkit").ok).toBe(false);
  });

  test("open by name, the unlisted ones too, and say how to reach their neighbours", () => {
    const entry = loadSkill(ctx(), "filmkit");
    expect(entry.ok && entry.body).toContain("Then load `/captions`.");
    expect(entry.ok && entry.body).toContain(join(film, "skills", "<name>", "SKILL.md"));
    const other = loadSkill(ctx(), "captions");
    expect(other.ok && other.body).toContain("How captions are set.");
    expect(loadSkill(ctx(), "nothing-of-the-kind").ok).toBe(false);
  });

  test("never stand in for a skill of the same name", () => {
    mkdirSync(join(skillsRoot, "one"));
    writeFileSync(join(skillsRoot, "one", "SKILL.md"), "---\ndescription: Ours.\n---\n");
    const ones = visibleSkills({ config: config(), dataDir, sessionKey: KEY, skillsRoot }).filter(
      (s) => s.name === "one",
    );
    rmSync(join(skillsRoot, "one"), { recursive: true });
    expect(ones.map((s) => s.description)).toEqual(["Ours."]);
  });
});

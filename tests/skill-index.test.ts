/**
 * The skill index in the system prompt.
 *
 * The model was told to look skills up and mostly did not: over the 90 days
 * to 2026-11-29 a skill was loaded on 1.4% of conversation turns, and
 * `list_skills` was called 122, 99 and 44 times a month while the paragraph
 * telling it to was in every prompt. When it did look it loaded one half the
 * time. So the catalogue is in the prompt, and what these tests hold is what
 * being in every prompt costs: it cannot outgrow its budget, it does not
 * change unless the catalogue does, a conversation is told only of skills it
 * can read, and every place that starts a turn hands one in.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/config.ts";
import { buildRunSystemPrompt } from "../src/model/context.ts";
import { buildSystemPrompt } from "../src/model/system-prompt.ts";
import {
  type IndexEntry,
  SKILL_INDEX_BUDGET_CHARS,
  WHEN_MAX_CHARS,
  clip,
  skillIndexFor,
  skillIndexText,
} from "../src/skills/index-text.ts";

const ROOT = join(import.meta.dir, "..");

const entry = (name: string, over: Partial<IndexEntry> = {}): IndexEntry => ({
  name,
  description: `What ${name} is, at some length, and then when to use it.`,
  when: `someone asks for ${name}`,
  group: "system",
  ...over,
});

const many = (n: number, over: Partial<IndexEntry> = {}): IndexEntry[] =>
  Array.from({ length: n }, (_, i) => entry(`skill-${String(i).padStart(4, "0")}`, over));

describe("the index text", () => {
  test("names every skill with the ask it is for", () => {
    const text = skillIndexText([entry("alpha"), entry("beta", { when: null })]);
    expect(text).toContain("  • alpha — someone asks for alpha");
    // No `when:` in the frontmatter: the description stands in.
    expect(text).toContain("  • beta — What beta is, at some length, and then when to use it.");
    expect(text).toContain("`read_skill(name)`");
  });

  test("no skills, no text", () => {
    expect(skillIndexText([])).toBe("");
  });

  test("the same entries in any order give the same bytes", () => {
    const entries = [
      entry("zeta"),
      entry("alpha"),
      entry("mine", { group: "yours" }),
      entry("curated-one", { group: "curated" }),
      entry("Beta"),
    ];
    const once = skillIndexText(entries);
    expect(skillIndexText([...entries].reverse())).toBe(once);
    expect(skillIndexText([entries[2]!, entries[0]!, entries[4]!, entries[1]!, entries[3]!])).toBe(
      once,
    );
    // A skill listed twice is one skill.
    expect(skillIndexText([...entries, entry("alpha")])).toBe(once);
  });

  test("what every conversation shares comes first, and reads the same in each", () => {
    const shared = [entry("alpha"), entry("omega"), entry("curated-one", { group: "curated" })];
    const plain = skillIndexText(shared);
    const withOwn = skillIndexText([
      ...shared,
      entry("aaa-mine", { group: "yours" }),
      entry("aab-theirs", { group: "public", publisher: "Riley" }),
    ]);
    // The conversation's own skills sort first by name and still come last.
    expect(withOwn.startsWith(plain)).toBe(true);
    const own = withOwn.slice(plain.length);
    expect(own).toContain("Written in this conversation:");
    expect(own).toContain("  • aaa-mine — ");
    expect(own).toContain("  • aab-theirs [from Riley] — ");
  });

  test("a long line is cut at a word and says so", () => {
    const long = "word ".repeat(60).trim();
    const cut = clip(long, WHEN_MAX_CHARS);
    expect(cut.length).toBeLessThanOrEqual(WHEN_MAX_CHARS);
    expect(cut.endsWith("…")).toBe(true);
    expect(
      cut
        .slice(0, -1)
        .split(" ")
        .every((w) => w === "word"),
    ).toBe(true);
    expect(clip("short enough", WHEN_MAX_CHARS)).toBe("short enough");
    expect(clip("two\n  lines", WHEN_MAX_CHARS)).toBe("two lines");
  });
});

describe("the budget", () => {
  test("is never exceeded, whatever the catalogue grows to", () => {
    for (const n of [1, 10, 39, 60, 100, 250, 1000, 5000]) {
      for (const budget of [SKILL_INDEX_BUDGET_CHARS, 2_000, 600, 50]) {
        const text = skillIndexText(many(n, { when: "w ".repeat(60) }), budget);
        expect(text.length).toBeLessThanOrEqual(budget);
      }
    }
  });

  test("lines get shorter before any skill goes unnamed", () => {
    // Too many for full lines, few enough for short ones.
    const entries = many(70, { when: "several words about when this one applies ".repeat(3) });
    const text = skillIndexText(entries);
    expect(text.length).toBeLessThanOrEqual(SKILL_INDEX_BUDGET_CHARS);
    for (const e of entries) expect(text).toContain(`  • ${e.name} — `);
    expect(text).toContain("…");
  });

  test("past that, names alone, and a pointer to the rest", () => {
    const entries = many(250);
    const text = skillIndexText(entries);
    for (const e of entries) expect(text).toContain(e.name);
    expect(text).not.toContain(" — someone asks");
    expect(text).toContain("`list_skills(query?)` says what each is for");
  });

  test("past that, what is left out is counted and said", () => {
    const entries = many(5000);
    const text = skillIndexText(entries);
    const named = entries.filter((e) => text.includes(e.name)).length;
    expect(named).toBeGreaterThan(100);
    expect(named).toBeLessThan(5000);
    expect(text).toContain(`…and ${5000 - named} more: \`list_skills()\` lists them all.`);
  });

  test("today's catalogue fits with every line whole", () => {
    // 27 that ship or are kept locally and the curator's cap of 12, with
    // names of 20 characters and every line at the longest allowed. When
    // this fails the budget no longer holds the catalogue it was sized for.
    const longest = { when: "w".repeat(WHEN_MAX_CHARS) };
    const named = (n: number, prefix: string, over: Partial<IndexEntry>) =>
      Array.from({ length: n }, (_, i) =>
        entry(`${prefix}-${String(i).padStart(20 - prefix.length - 1, "0")}`, over),
      );
    const text = skillIndexText([
      ...named(27, "shipped", longest),
      ...named(12, "curated", { ...longest, group: "curated" }),
    ]);
    expect(text.split("\n").filter((l) => l.endsWith(longest.when))).toHaveLength(39);
    expect(text).not.toContain("…");
    expect(text.length).toBeLessThanOrEqual(SKILL_INDEX_BUDGET_CHARS);
  });
});

describe("the tracked skills", () => {
  const tracked = Bun.spawnSync(["git", "ls-files", "skills/*/SKILL.md"], { cwd: ROOT })
    .stdout.toString()
    .split("\n")
    .filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p));

  test("each says when to reach for it, in one short line", () => {
    expect(tracked.length).toBeGreaterThan(10);
    const without: string[] = [];
    for (const path of tracked) {
      const md = readFileSync(join(ROOT, path), "utf8");
      const frontmatter = md.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
      const when = frontmatter.match(/^when:[ \t]*(.*)$/m)?.[1]?.trim() ?? "";
      if (!when || when.length > WHEN_MAX_CHARS) without.push(`${path} (${when.length})`);
    }
    expect(without).toEqual([]);
  });
});

describe("the index in the prompt", () => {
  const prompt = (over: Record<string, unknown> = {}) =>
    buildSystemPrompt({
      senderLabel: "Riley",
      senderHandle: null,
      isGroup: false,
      sandboxPath: "/tmp/edmund-skill-index-test",
      radarOmegaEnabled: true,
      ...over,
    });
  const index = skillIndexText([entry("alpha"), entry("omega")]);

  test("is in the tools section when one is handed in", () => {
    const p = prompt({ skillIndex: index });
    expect(p).toContain(index);
    expect(p.indexOf(index)).toBeGreaterThan(p.indexOf("**Skills (packaged workflows"));
    expect(p.indexOf(index)).toBeLessThan(p.indexOf("**Built-in (non-MCP) tools**"));
    expect(p).not.toContain("%%SKILLS%%");
  });

  test("leaves nothing behind when there is none", () => {
    const p = prompt();
    expect(p).not.toContain("%%SKILLS%%");
    expect(p).not.toContain("Every skill you have here");
    // The skill tools are still described.
    expect(p).toContain("`read_skill(name)`");
    expect(p).toContain("unpublish_skill(name)` takes it back.\n\n**Built-in (non-MCP) tools**");
  });

  test("a `$` in a skill's line arrives as written", () => {
    const text = skillIndexText([
      entry("pricing", { when: "a quote under $& or $1 or $$ is asked" }),
    ]);
    expect(prompt({ skillIndex: text })).toContain("a quote under $& or $1 or $$ is asked");
  });

  test("the paragraph that told it to look is gone, with its figures", () => {
    const p = prompt({ skillIndex: index });
    expect(p).not.toContain("ALWAYS call before doing anything non-trivial");
    expect(p).not.toContain("Check the catalogue before you improvise");
    expect(p).not.toContain("82% of those");
  });
});

describe("who is handed an index", () => {
  const config = loadConfig(join(ROOT, "config.example.toml"));
  config.paths.data_dir = mkdtempSync(join(tmpdir(), "edh-skill-index-data-"));
  afterAll(() => rmSync(config.paths.data_dir, { recursive: true, force: true }));
  const index = skillIndexText([entry("alpha")]);
  const run = (guest?: { tier: "keyed-guest" | "vouched"; loadout: "guest" | "allowlisted" }) =>
    buildRunSystemPrompt(
      {
        sessionKey: "imessage:dm:+15550001111",
        senderLabel: "Riley",
        senderHandle: "+15550001111",
        sandboxPath: "/tmp/edmund-skill-index-test",
        skillIndex: index,
        guest: guest ? { ...guest, campaignContextPath: null } : undefined,
      },
      config,
    );

  test("a full conversation is", () => {
    expect(run()).toContain(index);
  });

  test("a guest on the reduced loadout is not, whatever the caller built", () => {
    expect(run({ tier: "vouched", loadout: "guest" })).not.toContain("Every skill you have here");
    expect(run({ tier: "keyed-guest", loadout: "guest" })).not.toContain("alpha — ");
  });

  test("a campaign guest on the allowlisted loadout is", () => {
    expect(run({ tier: "keyed-guest", loadout: "allowlisted" })).toContain(index);
  });
});

describe("one conversation's index", () => {
  const config = loadConfig(join(ROOT, "config.example.toml"));
  const mine = "imessage:dm:+15550001111";
  const other = "imessage:dm:+15550002222";

  const fixture = () => {
    const root = mkdtempSync(join(tmpdir(), "edh-skill-index-"));
    const skillsRoot = join(root, "skills");
    const dataDir = join(root, "data");
    const skill = (name: string, frontmatter: string) => {
      mkdirSync(join(skillsRoot, name), { recursive: true });
      writeFileSync(
        join(skillsRoot, name, "SKILL.md"),
        `---\nname: ${name}\n${frontmatter}\n---\nbody\n`,
      );
    };
    skill("shipped", "description: Ships with the harness.\nwhen: the shipped job comes up");
    skill("private-notes", "description: Written in one chat.\nwhen: that chat's own job comes up");
    skill("switched-off", "description: Disabled by the operator.\nwhen: never");
    const record = (name: string, over: Record<string, unknown>) => ({
      name,
      source: "self-authored",
      version: null,
      sha: "",
      installed_at: 1,
      needs_approval: false,
      approved_at: null,
      has_scripts: false,
      disabled: false,
      category: "self",
      ...over,
    });
    mkdirSync(join(dataDir, "state"), { recursive: true });
    writeFileSync(
      join(dataDir, "state", config.skills_marketplace.installed_db),
      JSON.stringify({
        version: 1,
        skills: {
          "private-notes": record("private-notes", { scope: mine, origin_scope: mine }),
          "switched-off": record("switched-off", { disabled: true }),
        },
      }),
    );
    return { root, skillsRoot, dataDir };
  };

  test("names a chat's own skill in that chat and in no other", () => {
    const { root, skillsRoot, dataDir } = fixture();
    try {
      const here = skillIndexFor({ config, dataDir, sessionKey: mine, skillsRoot });
      const there = skillIndexFor({ config, dataDir, sessionKey: other, skillsRoot });
      expect(here).toContain("  • shipped — the shipped job comes up");
      expect(here).toContain("  • private-notes — that chat's own job comes up");
      expect(there).toContain("  • shipped — the shipped job comes up");
      expect(there).not.toContain("private-notes");
      // A disabled skill is in nobody's.
      expect(here).not.toContain("switched-off");
      expect(there).not.toContain("switched-off");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("is empty, not an error, when the skills cannot be read", () => {
    const { root, dataDir } = fixture();
    try {
      const file = join(root, "not-a-folder");
      writeFileSync(file, "");
      expect(skillIndexFor({ config, dataDir, sessionKey: mine, skillsRoot: file })).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

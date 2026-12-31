import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../src/config/config.ts";
import { integrationToolSkills } from "../src/integrations/host.ts";
import { getRegistry } from "../src/integrations/registry.ts";
import { answerToolCall, assembleCoreTools, toolSkillsFor } from "../src/mcp/server.ts";
import { skillAnnotator, standingReader } from "../src/mcp/skill-standing.ts";
import { skillTools } from "../src/mcp/tools/skills.ts";
import type { ToolResult } from "../src/mcp/tools/types.ts";
import { StateStore } from "../src/sessions/store.ts";
import { SKILLS_ROOT, listSkills, visibleSkills } from "../src/skills/catalog.ts";
import {
  pruneTold,
  recordTold,
  skillStanding,
  standingNote,
  wasTold,
} from "../src/skills/standing.ts";
import {
  pruneUsage,
  readUsageEvents,
  recordSkillRead,
  summarizeUsage,
} from "../src/skills/usage.ts";
import { pruneSightings, skillVersion, versionSince } from "../src/skills/version.ts";

/**
 * Whether a skill's current text is in front of a conversation, and the one
 * line a tool's result carries when it is not.
 *
 * The cases are the ones measured on 2026-11-30: a chat that read the
 * printing skill, was compacted, and sliced two minutes later; a skill that
 * gained eleven reference files while three chats went on from memory; and a
 * list of skills with no dates in it.
 */

const KAY = "imessage:dm:+15555550141";
const SAM = "imessage:dm:+15555550142";
const DAY = 86_400_000;

let root: string;
let data: string;
let skills: string;

function writeSkill(name: string, body: string, frontmatter = `description: What ${name} does.`) {
  const dir = join(skills, name);
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\n${frontmatter}\n---\n\n${body}\n`);
  return dir;
}

function config() {
  const c = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: { dm: [], groups: [] },
    identity: {},
  });
  c.paths.data_dir = data;
  return c;
}

function compact(session: string, atMs: number) {
  const s = new StateStore(data);
  s.markCompacted(session, atMs);
  s.close();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "edh-standing-"));
  data = join(root, "data");
  skills = join(root, "skills");
  mkdirSync(join(data, "state"), { recursive: true });
  mkdirSync(skills, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a skill's version", () => {
  test("moves with the instructions, a reference, a script or a template, and with nothing else", () => {
    const dir = writeSkill("carving", "Step one.");
    writeFileSync(join(dir, "references", "wood.md"), "Oak is hard.");
    const v0 = skillVersion(dir)?.v;
    expect(v0).toMatch(/^[0-9a-f]{16}$/);

    // The catalogue's line about a skill is not the skill.
    writeSkill("carving", "Step one.", "description: Reworded.\nwhen: Someone wants a spoon.");
    expect(skillVersion(dir)?.v).toBe(v0);

    // A moved file time changes nothing in the file.
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(dir, "references", "wood.md"), later, later);
    expect(skillVersion(dir)?.v).toBe(v0);

    // What tools leave behind in the folder is not the skill either.
    mkdirSync(join(dir, "scripts", "__pycache__"), { recursive: true });
    writeFileSync(join(dir, "scripts", "__pycache__", "x.pyc"), "bytes");
    writeFileSync(join(dir, ".DS_Store"), "bytes");
    expect(skillVersion(dir)?.v).toBe(v0);

    writeFileSync(join(dir, "references", "wood.md"), "Oak is hard. Lime is soft.");
    const v1 = skillVersion(dir)?.v;
    expect(v1).not.toBe(v0);

    writeFileSync(join(dir, "references", "knives.md"), "Keep them sharp.");
    const v2 = skillVersion(dir)?.v;
    expect(v2).not.toBe(v1);

    writeFileSync(join(dir, "scripts", "plan.py"), "print('plan')");
    const v3 = skillVersion(dir)?.v;
    expect(v3).not.toBe(v2);

    mkdirSync(join(dir, "templates"));
    writeFileSync(join(dir, "templates", "card.html"), "<p>card</p>");
    const v4 = skillVersion(dir)?.v;
    expect(v4).not.toBe(v3);

    writeSkill("carving", "Step one. Step two.");
    expect(skillVersion(dir)?.v).not.toBe(v4);
  });

  test("a folder with no manifest has none", () => {
    mkdirSync(join(skills, "empty", "references"), { recursive: true });
    writeFileSync(join(skills, "empty", "references", "a.md"), "a");
    expect(skillVersion(join(skills, "empty"))).toBeNull();
    expect(skillVersion(join(skills, "absent"))).toBeNull();
  });

  test("is dated from its file time the first time a skill is seen, and from the sighting after that", () => {
    const dir = writeSkill("carving", "Step one.");
    const old = new Date(Date.now() - 20 * DAY);
    utimesSync(join(dir, "SKILL.md"), old, old);
    const first = skillVersion(dir);
    if (!first) throw new Error("no version");
    const now = Date.now();
    // Nothing on record: the file time is the best there is.
    const since0 = versionSince(data, "carving", first, now);
    expect(Math.abs(since0 - old.getTime())).toBeLessThan(2_000);
    // Asked again, the same answer, and no second line.
    expect(versionSince(data, "carving", first, now + 1_000)).toBe(since0);
    expect(
      readFileSync(join(data, "state", "skill-versions.jsonl"), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(1);

    // New text whose file time is made to look old: dated from when it was seen.
    writeSkill("carving", "Step one. Step two.");
    utimesSync(join(dir, "SKILL.md"), old, old);
    const second = skillVersion(dir);
    if (!second) throw new Error("no version");
    expect(second.v).not.toBe(first.v);
    expect(versionSince(data, "carving", second, now + 60_000)).toBe(now + 60_000);
    expect(versionSince(data, "carving", second, now + 90_000)).toBe(now + 60_000);
  });

  test("a record that cannot be written answers with the file time and does not throw", () => {
    const dir = writeSkill("carving", "Step one.");
    const v = skillVersion(dir);
    if (!v) throw new Error("no version");
    writeFileSync(join(root, "a-file"), "x");
    expect(versionSince(join(root, "a-file"), "carving", v)).toBe(Math.round(v.newestFileMs));
  });

  test("pruning keeps each skill's current version however old it is", () => {
    const now = Date.now();
    const lines = [
      { skill: "carving", v: "a", at_ms: now - 400 * DAY },
      { skill: "carving", v: "b", at_ms: now - 300 * DAY },
      { skill: "whittling", v: "c", at_ms: now - 200 * DAY },
      { skill: "whittling", v: "d", at_ms: now - 2 * DAY },
    ];
    writeFileSync(
      join(data, "state", "skill-versions.jsonl"),
      lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
    );
    expect(pruneSightings(data, 90, now)).toBe(2);
    const kept = readFileSync(join(data, "state", "skill-versions.jsonl"), "utf8");
    expect(kept).toContain('"v":"b"');
    expect(kept).toContain('"v":"d"');
    expect(kept).not.toContain('"v":"a"');
  });
});

describe("a recorded read", () => {
  test("carries the version, and pruning keeps it and any field it does not know", () => {
    recordSkillRead(data, "carving", KAY, "abc123");
    recordSkillRead(data, "carving", SAM);
    writeFileSync(
      join(data, "state", "skill-usage.jsonl"),
      `${readFileSync(join(data, "state", "skill-usage.jsonl"), "utf8")}${JSON.stringify({ skill: "carving", session: KAY, at_ms: Date.now(), later: "a field added some day" })}\n`,
    );
    expect(readUsageEvents(data)[0]?.v).toBe("abc123");
    expect(readUsageEvents(data)[1]?.v).toBeUndefined();
    expect(pruneUsage(data, 90)).toBe(3);
    const after = readFileSync(join(data, "state", "skill-usage.jsonl"), "utf8");
    expect(after).toContain('"v":"abc123"');
    expect(after).toContain('"later":"a field added some day"');
  });
});

describe("where a conversation stands with a skill", () => {
  const current = { v: "new", sinceMs: 1_000_000 };
  const at = (
    events: Array<{ at_ms: number; v?: string; session?: string; skill?: string }>,
    restartMs = 0,
  ) =>
    skillStanding({
      events: events.map((e) => ({ skill: "carving", session: KAY, ...e })),
      session: KAY,
      skill: "carving",
      current,
      restartMs,
    });

  test("never, when this conversation has no read on record", () => {
    expect(at([]).state).toBe("never");
    expect(at([{ at_ms: 2_000_000, v: "new", session: SAM }]).state).toBe("never");
    expect(at([{ at_ms: 2_000_000, v: "new", skill: "whittling" }]).state).toBe("never");
  });

  test("changed, when the text read is not the text there is now", () => {
    expect(at([{ at_ms: 2_000_000, v: "old" }])).toEqual({
      state: "changed",
      readMs: 2_000_000,
      sinceMs: 1_000_000,
    });
    // A read from before versions were recorded is held against the date.
    expect(at([{ at_ms: 900_000 }]).state).toBe("changed");
    expect(at([{ at_ms: 1_100_000 }]).state).toBe("current");
  });

  test("lapsed, when it was read as it is now and the conversation's memory has restarted since", () => {
    expect(at([{ at_ms: 2_000_000, v: "new" }], 2_500_000)).toEqual({
      state: "lapsed",
      readMs: 2_000_000,
    });
    expect(at([{ at_ms: 2_000_000, v: "new" }], 1_500_000).state).toBe("current");
    // Changed says more than lapsed, and is said first.
    expect(at([{ at_ms: 2_000_000, v: "old" }], 2_500_000).state).toBe("changed");
  });

  test("the newest read is the one that counts", () => {
    expect(
      at([
        { at_ms: 3_000_000, v: "new" },
        { at_ms: 2_000_000, v: "old" },
      ]).state,
    ).toBe("current");
    expect(
      at([
        { at_ms: 2_000_000, v: "new" },
        { at_ms: 3_000_000, v: "old" },
      ]).state,
    ).toBe("changed");
  });

  test("the line is a fact and the call that acts on it, and there is none when the skill is in view", () => {
    expect(standingNote("carving", { state: "current", readMs: 1 }, 90)).toBeNull();
    const never = standingNote("carving", { state: "never" }, 90);
    expect(never).toContain("read_skill('carving')");
    expect(never).toContain("90 days");
    const nov28 = new Date(2026, 10, 28, 12).getTime();
    const nov30 = new Date(2026, 10, 30, 12).getTime();
    const changed = standingNote(
      "carving",
      { state: "changed", readMs: nov28, sinceMs: nov30 },
      90,
    );
    expect(changed).toContain("changed (Nov 30)");
    expect(changed).toContain("last read it (Nov 28)");
    expect(changed).toContain("read_skill('carving')");
    const lapsed = standingNote("carving", { state: "lapsed", readMs: nov28 }, 90);
    expect(lapsed).toContain("Nov 28");
    expect(lapsed).toContain("no longer in front of you");
    expect(lapsed).toContain("read_skill('carving')");
  });
});

describe("a note is given once", () => {
  test("for a conversation, a skill and a text of it, until the conversation's memory restarts", () => {
    const t = Date.now();
    expect(wasTold(data, KAY, "carving", "v1", 0)).toBe(false);
    recordTold(data, KAY, "carving", "v1", t);
    expect(wasTold(data, KAY, "carving", "v1", 0)).toBe(true);
    expect(wasTold(data, SAM, "carving", "v1", 0)).toBe(false);
    expect(wasTold(data, KAY, "whittling", "v1", 0)).toBe(false);
    expect(wasTold(data, KAY, "carving", "v2", 0)).toBe(false);
    // Said before a compaction, it went with everything else from before it.
    expect(wasTold(data, KAY, "carving", "v1", t + 1)).toBe(false);
  });

  test("a note is not a read: the usage log, which retires skills by its count, never sees one", () => {
    recordTold(data, KAY, "carving", "v1");
    recordTold(data, KAY, "carving", "v2");
    expect(readUsageEvents(data)).toEqual([]);
    expect(summarizeUsage(readUsageEvents(data)).get("carving")).toBeUndefined();
    expect(existsSync(join(data, "state", "skill-usage.jsonl"))).toBe(false);
  });

  test("old notes are pruned", () => {
    const now = Date.now();
    recordTold(data, KAY, "carving", "v1", now - 100 * DAY);
    recordTold(data, KAY, "carving", "v2", now - DAY);
    expect(pruneTold(data, 90, now)).toBe(1);
    expect(wasTold(data, KAY, "carving", "v2", 0)).toBe(true);
    expect(wasTold(data, KAY, "carving", "v1", 0)).toBe(false);
  });
});

describe("the line beside a tool's result", () => {
  const ok: ToolResult = { content: [{ type: "text", text: "Sliced." }] };
  const texts = (r: ToolResult) => r.content.map((c) => (c.type === "text" ? c.text : ""));
  const annotator = (over: Partial<Parameters<typeof skillAnnotator>[0]> = {}) =>
    skillAnnotator({
      config: config(),
      dataDir: data,
      sessionKey: KAY,
      skillsRoot: skills,
      toolSkills: new Map([["carve_slice", ["carving"]]]),
      canRead: true,
      ...over,
    });

  test("a chat that never read the skill is told once, and a tool with no skill is left alone", () => {
    writeSkill("carving", "Step one.");
    const annotate = annotator();
    const first = annotate("carve_slice", ok);
    expect(texts(first)).toHaveLength(2);
    expect(texts(first)[0]).toBe("Sliced.");
    expect(texts(first)[1]).toContain("has not read it");
    expect(texts(first)[1]).toContain("read_skill('carving')");
    // Once: the second call is the tool's answer and nothing else.
    expect(annotate("carve_slice", ok)).toBe(ok);
    // A new tool server for the same conversation does not say it again.
    expect(annotator()("carve_slice", ok)).toBe(ok);
    expect(annotate("send_message", ok)).toBe(ok);
    // Another conversation is told for itself.
    expect(texts(annotator({ sessionKey: SAM })("carve_slice", ok))).toHaveLength(2);
  });

  test("the day it was built for: read, compacted, then sliced two minutes later", () => {
    const dir = writeSkill("carving", "Step one.");
    const t0 = Date.now() - 3 * 3_600_000;
    const min = 60_000;
    writeFileSync(
      join(data, "state", "skill-usage.jsonl"),
      `${JSON.stringify({ skill: "carving", session: KAY, at_ms: t0, v: skillVersion(dir)?.v })}\n`,
    );
    // Read and still in the conversation: nothing to say.
    expect(annotator({ now: () => t0 + 10 * min })("carve_slice", ok)).toBe(ok);

    compact(KAY, t0 + 60 * min);
    const after = annotator({ now: () => t0 + 62 * min })("carve_slice", ok);
    expect(texts(after)[1]).toContain("before its memory was last compacted");
    expect(texts(after)[1]).toContain("no longer in front of you");
    // Told once: the next slice, a minute on, is the tool's answer alone.
    expect(annotator({ now: () => t0 + 63 * min })("carve_slice", ok)).toBe(ok);

    // Compacted again: the note went with everything else, so it is said again.
    compact(KAY, t0 + 120 * min);
    expect(texts(annotator({ now: () => t0 + 121 * min })("carve_slice", ok))).toHaveLength(2);
    expect(annotator({ now: () => t0 + 122 * min })("carve_slice", ok)).toBe(ok);
  });

  test("a skill rewritten after the read is said to have changed, and reading it settles it", () => {
    const dir = writeSkill("carving", "Step one.");
    recordSkillRead(data, "carving", KAY, skillVersion(dir)?.v);
    expect(annotator()("carve_slice", ok)).toBe(ok);

    writeFileSync(join(dir, "references", "finish.md"), "Oil it.");
    const told = annotator()("carve_slice", ok);
    expect(texts(told)[1]).toContain("has changed");
    expect(texts(told)[1]).toContain("read_skill('carving')");

    recordSkillRead(data, "carving", KAY, skillVersion(dir)?.v);
    expect(annotator()("carve_slice", ok)).toBe(ok);
  });

  test("it rides on a refusal too, which is when memory of a skill shows its age", () => {
    writeSkill("carving", "Step one.");
    const refused: ToolResult = {
      content: [{ type: "text", text: "error: finish: Required" }],
      isError: true,
    };
    const out = annotator()("carve_slice", refused);
    expect(out.isError).toBe(true);
    expect(texts(out)[1]).toContain("read_skill('carving')");
  });

  test("nothing is said where it could not be acted on", () => {
    writeSkill("carving", "Step one.");
    // A session with no read_skill.
    expect(annotator({ canRead: false })("carve_slice", ok)).toBe(ok);
    // A skill that is not there, or not this conversation's to see.
    expect(
      annotator({ toolSkills: new Map([["carve_slice", ["absent"]]]) })("carve_slice", ok),
    ).toBe(ok);
    writeFileSync(
      join(data, "state", config().skills_marketplace.installed_db),
      JSON.stringify({
        version: 1,
        skills: {
          carving: { name: "carving", source: "self-authored", scope: SAM, installed_at: 1 },
        },
      }),
    );
    expect(annotator()("carve_slice", ok)).toBe(ok);
    expect(texts(annotator({ sessionKey: SAM })("carve_slice", ok))).toHaveLength(2);
  });

  test("a tool with two skills names each that is not in view, in one block", () => {
    const a = writeSkill("carving", "Step one.");
    writeSkill("sharpening", "Hone.");
    recordSkillRead(data, "carving", KAY, skillVersion(a)?.v);
    const out = annotator({ toolSkills: new Map([["carve_slice", ["carving", "sharpening"]]]) })(
      "carve_slice",
      ok,
    );
    expect(texts(out)).toHaveLength(2);
    expect(texts(out)[1]).toContain("sharpening");
    expect(texts(out)[1]).not.toContain("`carving`");
  });

  test("a data folder it cannot use costs the tool's answer nothing", () => {
    writeSkill("carving", "Step one.");
    writeFileSync(join(root, "a-file"), "x");
    expect(annotator({ dataDir: join(root, "a-file") })("carve_slice", ok)).toBe(ok);
  });

  test("an error inside it is swallowed: the tool's answer comes back as it was", () => {
    writeSkill("carving", "Step one.");
    const broken = {
      get() {
        throw new Error("the pairing could not be read");
      },
    } as unknown as ReadonlyMap<string, readonly string[]>;
    expect(annotator({ toolSkills: broken })("carve_slice", ok)).toBe(ok);
  });

  test("a call the server refuses carries it too: an argument the tool lacks, and one it requires", async () => {
    writeSkill("carving", "Step one.");
    const tool = {
      name: "carve_slice",
      description: "Slice a carving.",
      inputSchema: z.object({ finish: z.enum(["fast", "display"]) }),
      handler: () => ok,
      skill: "carving",
    };
    const toolMap = new Map([[tool.name, tool]]);
    const pairs = toolSkillsFor([tool], config());
    expect(pairs.get("carve_slice")).toEqual(["carving"]);
    const answer = (session: string, args: unknown) =>
      answerToolCall(
        toolMap,
        annotator({ toolSkills: pairs, sessionKey: session }),
        "carve_slice",
        args,
      );

    // The finish became required after this chat last used the tool from memory.
    const missing = await answer(KAY, {});
    expect(missing.isError).toBe(true);
    expect(texts(missing).at(-1)).toContain("read_skill('carving')");

    // An argument the tool does not have is refused before the tool runs.
    const unknown = await answer(SAM, { finish: "fast", quality: "draft" });
    expect(unknown.isError).toBe(true);
    expect(texts(unknown).at(-1)).toContain("read_skill('carving')");

    // A call that works, in a chat already told: the answer alone.
    expect(await answer(KAY, { finish: "fast" })).toBe(ok);
    // A tool nobody paired with a skill is never annotated.
    const plain = { ...tool, name: "carve_status", skill: undefined };
    const out = await answerToolCall(
      new Map([[plain.name, plain]]),
      annotator({
        toolSkills: toolSkillsFor([plain], config()),
        sessionKey: "imessage:dm:+15555550143",
      }),
      "carve_status",
      { finish: "fast" },
    );
    expect(out).toBe(ok);
  });
});

describe("which skills go with which tools", () => {
  test("an integration's tools take its skills from its manifest", () => {
    const pairs = integrationToolSkills(config());
    // The printer's manifest is the case this was built on.
    expect(pairs.get("print_slice")).toEqual(["printing"]);
    expect(pairs.get("printer_status")).toEqual(["printing"]);
    expect(pairs.get("kitchen_status")).toEqual(["kitchen"]);
    expect(pairs.has("send_message")).toBe(false);
    // Every skill a manifest pairs with a tool is a skill that exists, or the
    // line would never be given and nobody would know.
    const real = new Set(listSkills().map((s) => s.name));
    const named = new Set([...pairs.values()].flat());
    const missing = [...named].filter((s) => !real.has(s));
    // radaromega-fastpath is declared by its manifest and ships separately.
    expect(missing.filter((s) => s !== "radaromega-fastpath")).toEqual([]);
  });

  test("a manifest with a skill names every tool of its own, or says why not", async () => {
    // The mirror's named 14 of 22, so a conversation that had lost the skill
    // was never told so by the other eight.
    const left: Record<string, string[]> = {
      // Putting the mirror away takes nothing from the skill, and the line
      // would come as the conversation ends.
      mirror: ["Close"],
    };
    const c = config();
    const checked: string[] = [];
    for (const { manifest } of getRegistry().enabled()) {
      if (!manifest.instructions.skills?.length || manifest.tools.length === 0) continue;
      const settings = c as Record<string, unknown>;
      const key = manifest.config_key ?? manifest.name;
      settings[key] = { ...(settings[key] as object), enabled: true };
      const mod = await getRegistry().importModule(manifest.name, "tools.ts");
      const ctx = {
        config: c,
        contacts: { displayName: () => null },
        sessionKey: `${manifest.session_namespace ?? "imessage:dm"}:+15555550141`,
        chatGuids: [],
        sandboxPath: root,
        dataDir: data,
      };
      for (const group of manifest.tools) {
        const make = mod?.[group.export_name] as (ctx: unknown) => { name: string }[];
        const real = make(ctx).map((t) => t.name);
        const declared = [...group.provides, ...(left[manifest.name] ?? [])];
        expect({ [manifest.name]: declared.sort() }).toEqual({ [manifest.name]: real.sort() });
      }
      checked.push(manifest.name);
    }
    expect(checked).toContain("mirror");
    expect(checked).toContain("printer");
  });

  test("the catalog finds the skills from its own place in the checkout", () => {
    expect(existsSync(join(SKILLS_ROOT, "printing", "SKILL.md"))).toBe(true);
  });

  test("a tool that ships with the harness names its own, and the skill it names exists", () => {
    const ctx = {
      config: config(),
      cron: null,
      chatDb: null,
      contacts: null,
      sessionKey: KAY,
      chatGuids: [],
      sandboxPath: root,
      dataDir: data,
      bgJobs: null,
      guestTier: null,
    } as never;
    const tools = assembleCoreTools(ctx);
    const pairs = toolSkillsFor(tools, config());
    expect(pairs.get("generate_image")).toEqual(["generation"]);
    expect(pairs.get("analyze_video")).toEqual(["video"]);
    const real = new Set(listSkills().map((s) => s.name));
    const named = tools.flatMap((t) => (t.skill ? [t.skill].flat() : []));
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((s) => !real.has(s))).toEqual([]);
  });

  test("an overlay with no when-line keeps the tracked manifest's", () => {
    const dir = writeSkill(
      "carving",
      "Step one.",
      "description: Carve.\nwhen: Someone wants a spoon.",
    );
    const find = () => listSkills(skills).find((s) => s.name === "carving");
    expect(find()?.when).toBe("Someone wants a spoon.");
    writeFileSync(
      join(dir, "SKILL.local.md"),
      "---\nname: carving\ndescription: Carve, at home.\n---\n\nLocal.\n",
    );
    expect(find()?.description).toBe("Carve, at home.");
    expect(find()?.when).toBe("Someone wants a spoon.");
    writeFileSync(
      join(dir, "SKILL.local.md"),
      "---\nname: carving\ndescription: Carve, at home.\nwhen: The overlay says when.\n---\n\nLocal.\n",
    );
    expect(find()?.when).toBe("The overlay says when.");
    expect(listSkills(skills).find((s) => s.name === "absent")).toBeUndefined();
  });
});

describe("a new skill needs nothing but itself", () => {
  test("written through the tool's own path, it is in the prompt's index, the list and the pairing with no other edit", async () => {
    const { authorSkill, updateAuthoredSkill } = await import("../src/skills/author.ts");
    const { skillIndexFor } = await import("../src/skills/index-text.ts");
    const opts = {
      skillsRoot: skills,
      dbPath: join(data, "state", config().skills_marketplace.installed_db),
      requireApprovalForScripts: true,
    };
    const index = (session: string) =>
      skillIndexFor({ config: config(), dataDir: data, sessionKey: session, skillsRoot: skills });
    expect(index(KAY)).not.toContain("spoon-carving");

    const made = authorSkill({
      name: "spoon-carving",
      description: "Carve a spoon from green wood, start to finish.",
      instructions: "Split the log. Rough it out. Hollow the bowl.",
      when: "someone wants to carve a spoon",
      extraFiles: [],
      scope: KAY,
      originScope: KAY,
      opts,
    });
    expect(made.ok).toBe(true);

    // In the index of the chat it was written in, by its own line.
    expect(index(KAY)).toContain("spoon-carving");
    expect(index(KAY)).toContain("someone wants to carve a spoon");
    // And in no other chat's.
    expect(index(SAM)).not.toContain("spoon-carving");
    // One list for the index, the catalogue and the note.
    const mine = visibleSkills({
      config: config(),
      dataDir: data,
      sessionKey: KAY,
      skillsRoot: skills,
    }).find((s) => s.name === "spoon-carving");
    expect(mine?.when).toBe("someone wants to carve a spoon");
    expect(mine?.group).toBe("yours");

    // It has a version from birth, an edit to its text makes a new one, and
    // rewording its line in the index does not.
    const v0 = skillVersion(join(skills, "spoon-carving"))?.v;
    updateAuthoredSkill({
      name: "spoon-carving",
      when: "a spoon is wanted",
      extraFiles: [],
      sessionKey: KAY,
      opts,
    });
    expect(index(KAY)).toContain("a spoon is wanted");
    expect(skillVersion(join(skills, "spoon-carving"))?.v).toBe(v0);
    updateAuthoredSkill({
      name: "spoon-carving",
      instructions: "Split the log. Rough it out. Hollow the bowl. Oil it.",
      extraFiles: [],
      sessionKey: KAY,
      opts,
    });
    expect(skillVersion(join(skills, "spoon-carving"))?.v).not.toBe(v0);
    expect(index(KAY)).toContain("a spoon is wanted");
  });
});

describe("the list of skills", () => {
  const ctx = () =>
    ({
      config: config(),
      cron: null,
      chatDb: null,
      contacts: null,
      sessionKey: KAY,
      chatGuids: [],
      sandboxPath: root,
      dataDir: data,
      bgJobs: null,
      guestTier: null,
    }) as never;
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = skillTools(ctx()).find((t) => t.name === name);
    if (!tool) throw new Error(`no ${name}`);
    const r = await tool.handler(args as never);
    return r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  };

  test("dates every skill, and says which have changed since this conversation read them", async () => {
    // The real catalogue, with this conversation's reads in a data folder of its own.
    const printing = visibleSkills({ config: config(), dataDir: data, sessionKey: KAY }).find(
      (s) => s.name === "printing",
    );
    if (!printing) throw new Error("the printing skill is not in the catalogue");
    const plain = await call("list_skills", { query: "printing" });
    expect(plain).toMatch(/• printing \(text from [A-Z][a-z]{2} \d{1,2}\) — /);
    expect(plain).not.toContain("Changed since this conversation");

    // It read some earlier text of the skill.
    writeFileSync(
      join(data, "state", "skill-usage.jsonl"),
      `${JSON.stringify({ skill: "printing", session: KAY, at_ms: Date.now() - 2 * DAY, v: "an-earlier-text" })}\n`,
    );
    const stale = await call("list_skills", { query: "printing" });
    expect(stale.split("\n")[0]).toMatch(
      /^Changed since this conversation last read them: printing \(/,
    );
    expect(stale).toContain("changed since you read it here on");

    // Reading it records the text that was read, and the list says so.
    const body = await call("read_skill", { name: "printing" });
    expect(body).toContain("# Printing");
    const read = readUsageEvents(data).at(-1);
    expect(read?.v).toBe(skillVersion(printing.dir)?.v);
    const fresh = await call("list_skills", { query: "printing" });
    expect(fresh).toContain("read here, still in front of you");
    expect(fresh).not.toContain("Changed since this conversation");

    // Compacted: the same read no longer puts the text in front of the chat.
    compact(KAY, Date.now() + 1_000);
    const reader = standingReader({ config: config(), dataDir: data, sessionKey: KAY });
    expect(reader(printing)?.standing.state).toBe("lapsed");
    expect(await call("list_skills", { query: "printing" })).toContain(
      "before your memory was last compacted",
    );
  });
});

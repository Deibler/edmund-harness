import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import { type JevQuestion, type JevResult, askJev } from "../src/jev/client.ts";
import { StateStore } from "../src/sessions/store.ts";
import { makeSkillSuggester, scoreSkills } from "../src/skills/suggest.ts";
import { recordSkillRead } from "../src/skills/usage.ts";
import { skillVersion } from "../src/skills/version.ts";

/**
 * Naming a skill beside the message it is a job for.
 *
 * The decision model is asked one question per skill the conversation has,
 * and a skill is named only at or over a threshold. The tests that matter
 * are about restraint, as they were for the embedder this replaces: nothing
 * named below the threshold, nothing when it is off, and a turn that is
 * never kept waiting.
 */

const KAY = "imessage:dm:+15555550151";
const SAM = "imessage:dm:+15555550152";

let root: string;
let data: string;
let skills: string;

function writeSkill(name: string, when: string | null, description = `What ${name} does.`) {
  const dir = join(skills, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n${when ? `when: ${when}\n` : ""}---\n\nSteps.\n`,
  );
  return dir;
}

function config(over: Record<string, unknown> = {}) {
  const c = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: { dm: [], groups: [] },
    identity: {},
    skill_suggest: { enabled: true, ...over },
  });
  c.paths.data_dir = data;
  return c;
}

/** A stand-in for the model: answers each question from a table keyed by skill name. */
function asker(table: Record<string, number>, seen: Array<{ state: unknown; n: number }> = []) {
  return async (state: unknown, questions: Record<string, JevQuestion>): Promise<JevResult> => {
    seen.push({ state, n: Object.keys(questions).length });
    const answers: Record<string, number> = {};
    for (const [id, q] of Object.entries(questions)) {
      const name = String(q.instructions).match(/the "([^"]+)" playbook/)?.[1] ?? "";
      answers[id] = table[name] ?? 0.01;
    }
    return { answers, cost: 0.0002, attempts: ["HTTP 200 after 0.2s"] };
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "edh-suggest-"));
  data = join(root, "data");
  skills = join(root, "skills");
  mkdirSync(join(data, "state"), { recursive: true });
  mkdirSync(skills, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("scoring a message against the skills", () => {
  test("one request, one question per skill, the skill's own when-line as what it is for", async () => {
    const asked: Array<Record<string, JevQuestion>> = [];
    const states: unknown[] = [];
    const out = await scoreSkills({
      text: "find me a short hike with a waterfall",
      before: ["a", "b", "what are you up to saturday"],
      entries: [
        { name: "hike", when: "someone asks for a hike or a trail", description: "Hike briefs." },
        { name: 'odd name; with "quotes"', when: null, description: "Described, with no when." },
      ],
      ask: async (state, questions) => {
        states.push(state);
        asked.push(questions);
        return { answers: { s0: 0.97, s1: 0.2 }, cost: 0.0002, attempts: [] };
      },
    });
    expect(asked).toHaveLength(1);
    const q = asked[0]!;
    // Ids by position, so a name is never an id.
    expect(Object.keys(q)).toEqual(["s0", "s1"]);
    expect(q.s0?.type).toBe("noul");
    expect(String(q.s0?.instructions)).toContain("someone asks for a hike or a trail");
    // No when-line: the description stands in.
    expect(String(q.s1?.instructions)).toContain("Described, with no when.");
    expect(states[0]).toEqual({
      latest_message: "find me a short hike with a waterfall",
      earlier_messages: ["b", "what are you up to saturday"],
    });
    expect(out.scores.map((s) => s.name)).toEqual(["hike", 'odd name; with "quotes"']);
    expect(out.scores[0]?.p).toBe(0.97);
    expect(out.cost).toBe(0.0002);
  });

  test("nothing to score asks nothing, a long message is cut, and a failed ask is the caller's to handle", async () => {
    let calls = 0;
    const none = await scoreSkills({
      text: "hello",
      entries: [],
      ask: async () => {
        calls++;
        return { answers: {}, cost: 0, attempts: [] };
      },
    });
    expect(none.scores).toEqual([]);
    expect(calls).toBe(0);

    let sent = "";
    await scoreSkills({
      text: `start ${"x".repeat(5_000)} the ask is at the end`,
      entries: [{ name: "a", when: "x", description: "" }],
      ask: async (state) => {
        sent = (state as { latest_message: string }).latest_message;
        return { answers: { s0: 0.5 }, cost: 0, attempts: [] };
      },
    });
    expect(sent.length).toBeLessThan(1_300);
    expect(sent.startsWith("start ")).toBe(true);
    expect(sent.endsWith("the ask is at the end")).toBe(true);

    await expect(
      scoreSkills({
        text: "hello",
        entries: [{ name: "a", when: "x", description: "" }],
        ask: async () => {
          throw new Error("Jev answered HTTP 529");
        },
      }),
    ).rejects.toThrow("529");
  });
});

describe("what a turn is given", () => {
  const suggester = (
    table: Record<string, number>,
    over: Record<string, unknown> = {},
    seen: Array<{ state: unknown; n: number }> = [],
  ) =>
    makeSkillSuggester({
      config: config(over),
      dataDir: data,
      skillsRoot: skills,
      ask: asker(table, seen),
    });

  test("a skill at or over the threshold is named, best first, and never more than the limit", async () => {
    writeSkill("hike", "someone asks for a hike");
    writeSkill("places", "someone wants somewhere nearby");
    writeSkill("weather", "any weather ask");
    writeSkill("agents", "long work to hand off");
    const table = { hike: 0.98, places: 0.91, weather: 0.9, agents: 0.62 };
    expect(await suggester(table)(KAY, "a short hike near here")).toEqual(["hike", "places"]);
    expect(await suggester(table, { max: 3 })(KAY, "a short hike near here")).toEqual([
      "hike",
      "places",
      "weather",
    ]);
    expect(await suggester(table, { threshold: 0.95 })(KAY, "a short hike near here")).toEqual([
      "hike",
    ]);
  });

  test("restraint: below the threshold nothing is named, and off means the model is not asked", async () => {
    writeSkill("hike", "someone asks for a hike");
    const seen: Array<{ state: unknown; n: number }> = [];
    expect(await suggester({ hike: 0.89 }, {}, seen)(KAY, "lol ok thanks")).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(await suggester({ hike: 0.99 }, { enabled: false }, seen)(KAY, "a hike please")).toEqual(
      [],
    );
    expect(await suggester({ hike: 0.99 }, {}, seen)(KAY, "   ")).toEqual([]);
    // Neither the switched-off call nor the empty message reached the model.
    expect(seen).toHaveLength(1);
  });

  test("with no key and no stand-in, nothing is asked and nothing is named", async () => {
    writeSkill("hike", "someone asks for a hike");
    const real = makeSkillSuggester({ config: config(), dataDir: data, skillsRoot: skills });
    expect(await real(KAY, "a hike please")).toEqual([]);
  });

  test("a skill already in front of the conversation is not asked about", async () => {
    const hike = writeSkill("hike", "someone asks for a hike");
    writeSkill("places", "someone wants somewhere nearby");
    recordSkillRead(data, "hike", KAY, skillVersion(hike)?.v);
    const seen: Array<{ state: unknown; n: number }> = [];
    const table = { hike: 0.99, places: 0.95 };
    // Kay has it in view: one question, and the other skill is what is named.
    expect(await suggester(table, {}, seen)(KAY, "a hike please")).toEqual(["places"]);
    expect(seen[0]?.n).toBe(1);
    // Sam has not read it: both are asked about.
    expect(await suggester(table, {}, seen)(SAM, "a hike please")).toEqual(["hike", "places"]);
    expect(seen[1]?.n).toBe(2);

    // Compacted: Kay's copy is gone, so it is worth naming again.
    const s = new StateStore(data);
    s.markCompacted(KAY, Date.now() + 60_000);
    s.close();
    expect(await suggester(table, {}, seen)(KAY, "a hike please")).toEqual(["hike", "places"]);
    // The daemon hands the restart time in from the store it already holds.
    const handed = makeSkillSuggester({
      config: config(),
      dataDir: data,
      skillsRoot: skills,
      ask: asker(table, seen),
      lastRestart: () => 0,
    });
    expect(await handed(KAY, "a hike please")).toEqual(["places"]);
  });

  test("a chat is scored only against the skills it has", async () => {
    writeSkill("hike", "someone asks for a hike");
    writeSkill("odds", "someone asks what the odds are");
    writeFileSync(
      join(data, "state", config().skills_marketplace.installed_db),
      JSON.stringify({
        version: 1,
        skills: { odds: { name: "odds", source: "self-authored", scope: SAM, installed_at: 1 } },
      }),
    );
    const seen: Array<{ state: unknown; n: number }> = [];
    expect(await suggester({ odds: 0.99, hike: 0.2 }, {}, seen)(KAY, "what are the odds")).toEqual(
      [],
    );
    expect(seen[0]?.n).toBe(1);
    expect(await suggester({ odds: 0.99, hike: 0.2 }, {}, seen)(SAM, "what are the odds")).toEqual([
      "odds",
    ]);
  });

  test("a turn is never kept waiting: a slow answer, a failed one and a broken data folder all give an empty list", async () => {
    writeSkill("hike", "someone asks for a hike");
    const slow = makeSkillSuggester({
      config: config({ deadline_ms: 40 }),
      dataDir: data,
      skillsRoot: skills,
      ask: () => new Promise<JevResult>(() => {}),
    });
    const t0 = Date.now();
    expect(await slow(KAY, "a hike please")).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(1_000);

    // An answer that arrives after the deadline, and then fails, harms nothing.
    const lateFailure = makeSkillSuggester({
      config: config({ deadline_ms: 20 }),
      dataDir: data,
      skillsRoot: skills,
      ask: () =>
        new Promise<JevResult>((_, reject) => setTimeout(() => reject(new Error("529")), 60)),
    });
    expect(await lateFailure(KAY, "a hike please")).toEqual([]);
    await new Promise((r) => setTimeout(r, 90));

    const failing = makeSkillSuggester({
      config: config(),
      dataDir: data,
      skillsRoot: skills,
      ask: async () => {
        throw new Error("Jev answered HTTP 529");
      },
    });
    expect(await failing(KAY, "a hike please")).toEqual([]);

    writeFileSync(join(root, "a-file"), "x");
    const broken = makeSkillSuggester({
      config: config(),
      dataDir: join(root, "a-file"),
      skillsRoot: join(root, "no-such-folder"),
      ask: asker({ hike: 0.99 }),
    });
    expect(await broken(KAY, "a hike please")).toEqual([]);
  });

  test("a new skill is scored from its first message, with no list to add it to", async () => {
    const s = suggester({ "spoon-carving": 0.97 });
    expect(await s(KAY, "how do I carve a spoon")).toEqual([]);
    writeSkill("spoon-carving", "someone wants to carve a spoon");
    expect(await s(KAY, "how do I carve a spoon")).toEqual(["spoon-carving"]);
  });
});

describe("asking the model once", () => {
  const overloaded = () => {
    let calls = 0;
    const doFetch = (async () => {
      calls++;
      return new Response("busy", { status: 529 });
    }) as unknown as typeof fetch;
    return { doFetch, count: () => calls };
  };
  const q: Record<string, JevQuestion> = { a: { type: "noul", instructions: "?" } };

  test("a caller that wants one try gets one, and the default still retries", async () => {
    const once = overloaded();
    await expect(
      askJev({}, q, {
        apiKey: "k",
        model: "m",
        fetch: once.doFetch,
        sleep: async () => {},
        tries: 1,
      }),
    ).rejects.toThrow("529");
    expect(once.count()).toBe(1);

    const usual = overloaded();
    await expect(
      askJev({}, q, { apiKey: "k", model: "m", fetch: usual.doFetch, sleep: async () => {} }),
    ).rejects.toThrow("529");
    expect(usual.count()).toBe(4);

    // Asking for more than there are retry delays, or for none, stays in bounds.
    const many = overloaded();
    await expect(
      askJev({}, q, {
        apiKey: "k",
        model: "m",
        fetch: many.doFetch,
        sleep: async () => {},
        tries: 99,
      }),
    ).rejects.toThrow();
    expect(many.count()).toBe(4);
    const zero = overloaded();
    await expect(
      askJev({}, q, {
        apiKey: "k",
        model: "m",
        fetch: zero.doFetch,
        sleep: async () => {},
        tries: 0,
      }),
    ).rejects.toThrow();
    expect(zero.count()).toBe(1);
  });

  test("the suggester asks for exactly that: one try, no longer than the turn will wait", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "skills", "suggest.ts"), "utf8");
    expect(src).toContain("tries: 1,");
    expect(src).toContain("attemptTimeoutMs: cfg.deadline_ms,");
  });
});

describe("a turn asks, and names what it is told", () => {
  test("the suggester is asked beside recall and its names reach the envelope", () => {
    const turn = readFileSync(join(import.meta.dir, "..", "src", "channels", "turn.ts"), "utf8");
    const asked = turn.indexOf("deps.suggestSkills &&");
    const awaited = turn.indexOf("await suggestPromise");
    const envelope = turn.indexOf("skillSuggestions,\n    });");
    expect(asked).toBeGreaterThan(0);
    // Asked before the turn's slow work is awaited, read after it.
    expect(asked).toBeLessThan(turn.indexOf("const recallResult = await autoRecallPromise;"));
    expect(awaited).toBeGreaterThan(turn.indexOf("const recallResult = await autoRecallPromise;"));
    expect(envelope).toBeGreaterThan(awaited);
    // Under the conditions recall runs under: the first pass of a turn, not a guest, not a call.
    expect(turn.slice(asked, asked + 200)).toContain("wantsAutoRecall(");
    const main = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");
    expect(main).toContain("suggestSkills: makeSkillSuggester({");
  });
});

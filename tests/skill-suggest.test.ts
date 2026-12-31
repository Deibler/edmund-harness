import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import { type JevQuestion, type JevResult, askJev } from "../src/jev/client.ts";
import { StateStore } from "../src/sessions/store.ts";
import {
  lateSuggestion,
  makeSkillSuggester,
  scoreSkills,
  takeSuggestion,
} from "../src/skills/suggest.ts";
import { recordSkillRead } from "../src/skills/usage.ts";
import { skillVersion } from "../src/skills/version.ts";
import { onItsOwnClock } from "./helpers/clock.ts";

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

  test(
    "a turn is never kept waiting: it takes what has come and goes on without what has not",
    onItsOwnClock(async () => {
      writeSkill("hike", "someone asks for a hike");
      const answering = (afterMs: number) =>
        makeSkillSuggester({
          config: config(),
          dataDir: data,
          skillsRoot: skills,
          ask: async (state, questions) => {
            await new Promise((r) => setTimeout(r, afterMs));
            return asker({ hike: 0.97 })(state, questions);
          },
        });

      // Already answered when the turn is ready: taken, nothing left over.
      const quick = answering(1)(KAY, "a hike please");
      await new Promise((r) => setTimeout(r, 30));
      expect(await takeSuggestion(quick)).toEqual({ names: ["hike"], late: null });

      // Still out when the turn is ready: the turn goes on at once, and the
      // answer is there for the running turn when it comes.
      const t0 = Date.now();
      const out = await takeSuggestion(answering(150)(KAY, "a hike please"));
      expect(Date.now() - t0).toBeLessThan(50);
      expect(out.names).toEqual([]);
      expect(await out.late).toEqual(["hike"]);

      // Never answered at all: the same, and nothing waits on it.
      const never = makeSkillSuggester({
        config: config(),
        dataDir: data,
        skillsRoot: skills,
        ask: () => new Promise<JevResult>(() => {}),
      });
      const t1 = Date.now();
      expect((await takeSuggestion(never(KAY, "a hike please"))).names).toEqual([]);
      expect(Date.now() - t1).toBeLessThan(50);
    }),
  );

  test("the first real message: the thread was busy for longer than the answer took, and the answer had come", async () => {
    writeSkill("hike", "someone asks for a hike");
    const pending = makeSkillSuggester({
      config: config(),
      dataDir: data,
      skillsRoot: skills,
      ask: async (state, questions) => {
        await new Promise((r) => setTimeout(r, 10));
        return asker({ hike: 0.97 })(state, questions);
      },
    })(KAY, "a hike please");
    // Recall holds the daemon's one thread for most of a second on most
    // messages. Here it is held for twelve times the answer's time.
    const until = Date.now() + 120;
    while (Date.now() < until) {
      // busy
    }
    expect((await takeSuggestion(pending)).names).toEqual(["hike"]);
  });

  test(
    "a failed ask, one that fails late and a broken data folder all give an empty list",
    onItsOwnClock(async () => {
      writeSkill("hike", "someone asks for a hike");
      // An answer the turn went on without, which then fails, harms nothing.
      const lateFailure = makeSkillSuggester({
        config: config(),
        dataDir: data,
        skillsRoot: skills,
        ask: () =>
          new Promise<JevResult>((_, reject) => setTimeout(() => reject(new Error("529")), 60)),
      });
      const out = await takeSuggestion(lateFailure(KAY, "a hike please"));
      expect(out.names).toEqual([]);
      expect(await out.late).toEqual([]);
      // A promise that rejects outright is an empty list too, never a throw.
      expect(await takeSuggestion(Promise.reject(new Error("boom")))).toEqual({
        names: [],
        late: null,
      });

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
    }),
  );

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

  test("only an endpoint that keeps nothing may answer, whoever is asking", async () => {
    let body: { provider?: unknown } = {};
    const doFetch = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return Response.json({ answers: { a: { type: "noul", noul: 0.5 } } });
    }) as unknown as typeof fetch;
    await askJev({}, q, { apiKey: "k", model: "m", fetch: doFetch });
    expect(body.provider).toEqual({ zdr: true, data_collection: "deny" });
  });

  test("the suggester asks for exactly that: one try, no longer than the turn will wait", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "skills", "suggest.ts"), "utf8");
    expect(src).toContain("tries: 1,");
    // Its own timeout bounds the request; the turn's wait is takeSuggestion's.
    expect(src).toContain("attemptTimeoutMs: REQUEST_TIMEOUT_MS,");
  });
});

describe("an answer that comes after the turn began", () => {
  type Shown = { ok: true; queued?: boolean } | { ok: false; reason: string };
  function turnStandIn() {
    let running = false;
    const written: string[] = [];
    return {
      written,
      start: () => {
        running = true;
      },
      inject: (text: string): Shown => {
        if (!running) return { ok: false, reason: "no turn running" };
        written.push(text);
        return { ok: true, queued: true };
      },
    };
  }
  const answer = () => {
    let resolve: (names: string[]) => void = () => {};
    const late = new Promise<string[]>((r) => {
      resolve = r;
    });
    return { late, resolve };
  };
  const note = (names: string[]) => `use ${names.join(",")}`;
  const settle = () => new Promise((r) => setTimeout(r, 5));

  test("goes to the turn once it has started, once", async () => {
    const t = turnStandIn();
    const a = answer();
    const late = lateSuggestion({ late: a.late, sessionKey: KAY, note, inject: t.inject });
    // Back before the worker has the turn: nothing can take it yet.
    a.resolve(["hike"]);
    await settle();
    expect(t.written).toEqual([]);
    t.start();
    late.poke();
    expect(t.written).toEqual(["use hike"]);
    late.poke();
    late.end();
    expect(t.written).toEqual(["use hike"]);
  });

  test("one that comes while the turn runs goes at once", async () => {
    const t = turnStandIn();
    const a = answer();
    t.start();
    const late = lateSuggestion({ late: a.late, sessionKey: KAY, note, inject: t.inject });
    a.resolve(["hike", "odds"]);
    await settle();
    expect(t.written).toEqual(["use hike,odds"]);
    late.end();
  });

  test("never after the turn, and never for an empty answer", async () => {
    const t = turnStandIn();
    const a = answer();
    t.start();
    const late = lateSuggestion({ late: a.late, sessionKey: KAY, note, inject: t.inject });
    late.end();
    a.resolve(["hike"]);
    await settle();
    late.poke();
    expect(t.written).toEqual([]);

    const b = answer();
    const empty = lateSuggestion({ late: b.late, sessionKey: KAY, note, inject: t.inject });
    b.resolve([]);
    await settle();
    empty.poke();
    expect(t.written).toEqual([]);
  });
});

describe("a turn asks, and names what it is told", () => {
  test("the suggester is asked beside recall and its names reach the envelope", () => {
    const turn = readFileSync(join(import.meta.dir, "..", "src", "channels", "turn.ts"), "utf8");
    const lookups = readFileSync(join(import.meta.dir, "../src/channels/turn/lookups.ts"), "utf8");
    const asked = lookups.indexOf("deps.suggestSkills &&");
    const awaited = lookups.indexOf("await takeSuggestion(suggestPromise)");
    // A late answer is offered at each sign of activity, and its delivery
    // ends before anything after the model call runs.
    expect(turn).toContain("lateSkills?.poke();");
    const ended = turn.indexOf("modelRun.then(endLateSkills, endLateSkills);");
    expect(ended).toBeGreaterThan(0);
    expect(ended).toBeLessThan(turn.indexOf("const result = await modelRun;"));
    expect(asked).toBeGreaterThan(0);
    // Asked before the turn's slow work is awaited, read after it.
    const recalled = lookups.indexOf("const recallResult = await autoRecallPromise;");
    expect(asked).toBeLessThan(lookups.indexOf("] = await Promise.all(["));
    expect(asked).toBeLessThan(recalled);
    expect(awaited).toBeGreaterThan(recalled);
    // The turn looks up first and writes its envelope from what that found.
    const envelope = readFileSync(
      join(import.meta.dir, "../src/channels/turn/envelope.ts"),
      "utf8",
    );
    expect(envelope).toContain("skillSuggestions } = found;");
    expect(envelope).toContain("skillSuggestions,\n  });");
    expect(turn.indexOf("await lookUp(")).toBeGreaterThan(0);
    expect(turn.indexOf("await lookUp(")).toBeLessThan(turn.indexOf("await assembleEnvelope("));
    // Under the conditions recall runs under: the first pass of a turn, not a guest, not a call.
    expect(lookups).toMatch(/const eligible = wantsAutoRecall\(/);
    expect(lookups.slice(asked, asked + 200)).toContain("&& eligible");
    const main = readFileSync(join(import.meta.dir, "..", "src", "main.ts"), "utf8");
    expect(main).toContain("suggestSkills: makeSkillSuggester({");
  });
});

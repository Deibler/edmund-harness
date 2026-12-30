/**
 * The two layers: the quick voice answers every turn, hands work over without
 * waiting for it, and the result is spoken at a pause.
 */
import { describe, expect, test } from "bun:test";
import type { QuickModel } from "../integrations/mirror/src/quick-model.ts";
import type { QuickToolName, ToolReply } from "../integrations/mirror/src/quick-tools.ts";
import { serveQuickTools } from "../integrations/mirror/src/quick-tools.ts";
import { MIRROR_PRIVACY_REPLY, QuickLayer } from "../integrations/mirror/src/quick.ts";
import type { MirrorStore } from "../integrations/mirror/src/store.ts";
import { PRIVACY_QUESTIONS, PUBLIC_QUESTIONS } from "../scripts/mirror-quick-house.ts";
import type { Config } from "../src/config/config.ts";

/** A reply is words, a tool call, or words, a call and what comes after it. */
type Reply = string | { say?: string; tool: [QuickToolName, object]; after?: string };

function rig(replies: Reply[], timing: { now?: () => number } = {}) {
  /** The cards on the glass at each flush. */
  const flushed: string[][] = [];
  const spoken: string[] = [];
  const announced: string[] = [];
  const handed: string[] = [];
  const jobs: string[] = [];
  const cards = new Map<string, unknown>();
  const outcomes: string[] = [];
  const asked: string[] = [];
  const state = { idle: true };
  let release: (() => void) | null = null;
  const hold = { on: false };
  const results: string[] = [];
  const layer = {} as { quick: QuickLayer };
  const model: QuickModel = {
    async ask(message, onText, onTool) {
      asked.push(message);
      if (hold.on) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      const reply = replies.shift() ?? "";
      const write = (text: string) => {
        for (let i = 0; i < text.length; i += 3) onText(text.slice(i, i + 3));
      };
      if (typeof reply === "string") {
        write(reply);
        return reply;
      }
      write(reply.say ?? "");
      onTool?.();
      const [name, input] = reply.tool;
      results.push((layer.quick.tools()[name] as (input: object) => ToolReply)(input).text);
      write(reply.after ?? "");
      return `${reply.say ?? ""}${reply.after ?? ""}`;
    },
    stop: () => release?.(),
    reset: () => {},
    close: () => {},
  };
  const quick = new QuickLayer({
    config: { mirror: { default_ttl_seconds: 300 }, paths: {} } as unknown as Config,
    store: {
      listContent: () => [...cards.values()],
      upsertContent: (c: { id: string }) => cards.set(c.id, c),
      removeContent: (id: string) => cards.delete(id),
      dismissAnswers: () => [],
    } as unknown as MirrorStore,
    model,
    host: {
      onTurnStarted: () => {},
      onModelTextDelta: (_, delta) => spoken.push(delta),
      onModelPhase: () => {},
      promiseKept: () => {},
      deliver: async (text) => outcomes.push(text),
      onTurnSettled: async (_, outcome) => void outcomes.push(outcome),
      idle: () => state.idle,
      announce: async (line) => announced.push(line) > 0,
      sentAway: () => false,
    },
    handOver: (task, id) => {
      handed.push(task);
      jobs.push(id);
    },
    pauseEveryMs: 5,
    afterTheirsMs: 40,
    flush: () => flushed.push([...cards.keys()]),
    now: timing.now,
  });
  layer.quick = quick;
  return {
    flushed,
    quick,
    spoken,
    announced,
    handed,
    jobs,
    cards,
    outcomes,
    asked,
    results,
    state,
    hold,
    go: () => release?.(),
  };
}

const settle = () => Bun.sleep(20);

describe("the quick voice", () => {
  test("says its sentence before the tool, and nothing after one that worked", async () => {
    const r = rig([
      {
        say: "Eight minutes, starting now.",
        tool: ["timer", { minutes: 8, name: "pasta" }],
        after: "Done.",
      },
    ]);
    r.quick.ask("time the pasta", "one");
    await settle();
    expect(r.outcomes).toEqual(["Eight minutes, starting now.", "delivered"]);
    expect(r.spoken.join("")).toBe("Eight minutes, starting now.");
    expect([...r.cards.keys()].some((id) => id.startsWith("quick-timer-"))).toBe(true);
  });

  test("a tool that fails is said", async () => {
    const r = rig([
      {
        say: "Here it is.",
        tool: ["show_screen", { name: "newsreel" }],
        after: "That screen isn't ready.",
      },
    ]);
    r.quick.ask("show the news", "one");
    await settle();
    expect(r.outcomes[0]).toBe("Here it is. That screen isn't ready.");
  });

  test("a name added by the model stays off the room's screen and out of the next prompt", async () => {
    const r = rig([
      {
        say: "Let me find out.",
        tool: [
          "hand_to_edmund",
          { task: "Marisol asked about a package", topic: "Marisol's package" },
        ],
      },
      "Yes.",
    ]);
    r.quick.ask("did my package arrive", "one");
    await settle();
    expect(r.handed).toHaveLength(1);
    expect(r.handed[0]).toContain("did my package arrive");
    expect(JSON.stringify([...r.cards.values()])).not.toContain("Marisol");
    r.quick.ask("are you still there", "two");
    await settle();
    expect(r.asked[1]).not.toContain("Marisol");
    r.quick.close();
  });

  test("a handed-over job does not block the next question", async () => {
    const r = rig([
      {
        say: "I'll find out.",
        tool: ["hand_to_edmund", { task: "what time the pharmacy closes" }],
      },
      "It's ten.",
    ]);
    r.quick.ask("when does the pharmacy close", "one");
    await settle();
    r.quick.ask("what time is it", "two");
    await settle();
    expect(r.handed).toHaveLength(1);
    expect(r.outcomes).toEqual(["I'll find out.", "delivered", "It's ten.", "delivered"]);
    expect(r.quick.pending()).toBe(1);
  });

  test("the handed-over result waits for a pause, and is on the glass at once", async () => {
    const r = rig([{ say: "I'll find out.", tool: ["hand_to_edmund", { task: "look it up" }] }]);
    r.quick.ask("look it up", "one");
    await settle();
    r.quick.started("turn:full", r.jobs);
    r.state.idle = false;
    expect(r.quick.result("It closes at nine.", "turn:full")).toBe(true);
    await settle();
    expect(r.cards.has("quick-result")).toBe(true);
    expect(r.announced).toEqual([]);
    r.state.idle = true;
    await settle();
    expect(r.announced).toEqual(["It closes at nine."]);
    expect(r.quick.pending()).toBe(0);
  });

  test("only the turn that carries a job can answer it", async () => {
    const r = rig([{ say: "I'll find out.", tool: ["hand_to_edmund", { task: "look it up" }] }]);
    r.quick.ask("look it up", "one");
    await settle();
    r.quick.started("turn:brief", []);
    expect(r.quick.result("The parcel is due tomorrow.", "turn:brief")).toBe(false);
    expect(r.quick.pending()).toBe(1);
  });

  test("a handed-over job that ends with nothing says so", async () => {
    const r = rig([{ say: "On it.", tool: ["hand_to_edmund", { task: "order the milk" }] }]);
    r.quick.ask("order milk", "one");
    await settle();
    r.quick.started("turn:full", r.jobs);
    r.quick.settled("turn:full", "silent");
    await settle();
    expect(r.announced).toEqual(["Sorry, I couldn't finish what you asked me to hand over."]);
  });

  test("words said while it is answering are answered together, not dropped", async () => {
    const r = rig(["One.", "Both."]);
    r.hold.on = true;
    r.quick.ask("first", "one");
    r.quick.ask("second", "two");
    r.quick.ask("third", "three");
    r.hold.on = false;
    r.go();
    await settle();
    expect(r.asked).toHaveLength(2);
    expect(r.asked[1]).toContain("second third");
  });

  test("stop drops the reply and what was handed over", async () => {
    const r = rig([
      { say: "I'll see.", tool: ["hand_to_edmund", { task: "research it" }] },
      "never said",
    ]);
    r.quick.ask("research it", "one");
    await settle();
    r.hold.on = true;
    r.quick.ask("more", "two");
    r.quick.stop();
    await settle();
    expect(r.quick.pending()).toBe(0);
    // The stopped turn is settled too, at once.
    expect(r.outcomes).toEqual(["I'll see.", "delivered", "interrupted"]);
  });

  test("a timer of a fraction of a minute is set in whole milliseconds", async () => {
    const r = rig([{ say: "Setting it.", tool: ["timer", { name: "egg", minutes: 1 / 3 }] }]);
    r.quick.ask("twenty second egg timer", "one");
    await settle();
    const card = [...r.cards.entries()].find(([id]) => id.startsWith("quick-timer-"))?.[1];
    expect(Number.isInteger((card as { props: { endsAtMs: number } }).props.endsAtMs)).toBe(true);
  });

  test("a timer that cannot be set is said not to be", async () => {
    const r = rig([{ say: "Sure.", tool: ["timer", { name: "egg", minutes: -1 }] }]);
    r.quick.ask("egg timer", "one");
    await settle();
    // The claim made before the tool answered is never said.
    expect(r.outcomes[0]).toBe("Sorry, that timer didn't take.");
    expect(r.spoken.join("")).not.toContain("Sure");
  });

  test("taking down one timer leaves the others; an unknown name is asked about", async () => {
    const r = rig([
      { say: "Set.", tool: ["timer", { name: "egg", minutes: 3 }] },
      { say: "Set.", tool: ["timer", { name: "pasta", minutes: 9 }] },
      { say: "Stopping it.", tool: ["take_down", { what: "the roast timer" }] },
      { say: "Done.", tool: ["take_down", { what: "the pasta timer" }] },
    ]);
    const names = () =>
      [...r.cards.entries()]
        .filter(([id]) => id.startsWith("quick-timer-"))
        .map(([, card]) => (card as { props: { label: string } }).props.label);
    for (const id of ["one", "two", "three"]) {
      r.quick.ask("timers", id);
      await settle();
    }
    expect(names()).toEqual(["egg", "pasta"]);
    expect(r.outcomes.join(" ")).toContain(
      "Which timer do you mean: the egg one or the pasta one?",
    );
    r.quick.ask("stop the pasta timer", "four");
    await settle();
    expect(names()).toEqual(["egg"]);
  });
});

describe("two conversations back to back", () => {
  const flight: Reply = {
    say: "Let me find out.",
    tool: ["hand_to_edmund", { task: "check the flight", topic: "my flight" }],
  };

  /** One conversation hands work over and another starts before the answer. */
  async function overlapped(timing: { now?: () => number } = {}) {
    const r = rig([flight, "Fifty four."], timing);
    r.quick.ask("check my flight", "one");
    await settle();
    r.quick.started("full-1", r.jobs);
    r.state.idle = false;
    r.quick.ask("what is nine times six", "two");
    await settle();
    return r;
  }

  test("the answer waits for their turn and says what it is about", async () => {
    const r = await overlapped();
    r.quick.result("It lands at four.", "full-1");
    await settle();
    expect(r.announced).toEqual([]);
    r.state.idle = true;
    await Bun.sleep(100);
    expect(r.announced).toEqual(["About the flight you asked for: It lands at four."]);
  });

  test("with the room quiet since, it goes on the glass only", async () => {
    let at = Date.now();
    const r = await overlapped({ now: () => at });
    at += 4 * 60_000;
    r.state.idle = true;
    r.quick.result("It lands at four.", "full-1");
    await Bun.sleep(100);
    expect(r.announced).toEqual([]);
    expect(JSON.stringify([...r.cards.values()])).toContain("It lands at four.");
  });

  test("after a goodbye it stays silent, whoever speaks next", async () => {
    const r = rig([flight, "Fifty four."]);
    r.quick.ask("check my flight", "one");
    await settle();
    r.quick.started("full-1", r.jobs);
    r.quick.leave();
    r.quick.ask("what is nine times six", "two");
    await settle();
    r.quick.result("It lands at four.", "full-1");
    await Bun.sleep(100);
    expect(r.announced).toEqual([]);
  });

  test("a timer still sounds in the middle of someone else's talk", async () => {
    const r = rig([{ say: "Set.", tool: ["timer", { name: "egg", minutes: 0.001 }] }, "Noon."]);
    r.quick.ask("egg timer", "one");
    await settle();
    r.quick.ask("what time is it", "two");
    await Bun.sleep(200);
    expect(r.announced).toEqual(["Your egg timer is done."]);
  });
});

describe("no claim before the fact", () => {
  test("a new timer is sent to the glass as soon as the tool has answered", async () => {
    const r = rig([{ say: "Three minutes.", tool: ["timer", { name: "egg", minutes: 3 }] }]);
    r.quick.ask("three minute egg timer", "one");
    await settle();
    expect(r.flushed[0]?.some((id) => id.startsWith("quick-timer-"))).toBe(true);
  });

  /** What had been said when the tool was called, and what was said in the end. */
  async function run(words: string, reply: Reply) {
    const r = rig([reply]);
    r.quick.ask(words, "one");
    await settle();
    return r;
  }

  test("a take-down that finds nothing is never claimed", async () => {
    const r = await run("take the news down", {
      say: "Taking it down.",
      tool: ["take_down", { what: "newsreel" }],
      after: "Nothing like that is up.",
    });
    expect(r.spoken.join("")).toBe("Nothing like that is up.");
  });

  test("and with nothing said after it, it is still not claimed", async () => {
    const r = await run("take the news down", {
      say: "Taking it down.",
      tool: ["take_down", { what: "newsreel" }],
    });
    expect(r.outcomes[0]).toBe("Sorry, that didn't work.");
  });

  test("one that works says what the model said, once the tool has answered", async () => {
    const r = await run("set an egg timer for three minutes", {
      say: "Three minutes for the egg.",
      tool: ["timer", { name: "egg", minutes: 3 }],
    });
    expect(r.spoken.join("")).toBe("Three minutes for the egg.");
  });

  test("talk about timers with no tool is said as it is", async () => {
    const r = await run("how long is left on the timer", "About two minutes.");
    expect(r.outcomes[0]).toBe("About two minutes.");
  });
});

describe("the quick voice's tools", () => {
  test("are served on this machine only, to whoever holds the key", async () => {
    const reply = () => ({ ok: true, text: "Done." });
    const server = serveQuickTools({
      show_screen: reply,
      take_down: reply,
      timer: reply,
      look_up: reply,
      hand_to_edmund: reply,
    });
    const { quick } = (await Bun.file(server.configPath).json()).mcpServers;
    expect(new URL(quick.url).hostname).toBe("127.0.0.1");
    expect((await fetch(quick.url, { method: "POST", body: "{}" })).status).toBe(401);
    const called = await fetch(quick.url, {
      method: "POST",
      headers: {
        ...quick.headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "timer", arguments: { minutes: 5, name: "tea" } },
      }),
    });
    expect((await called.json()).result.content[0].text).toBe("Done.");
    server.close();
  });
});

describe("shared room privacy at the tool boundary", () => {
  test("a private question stays local and gets a single spoken reply", async () => {
    for (const { q } of PRIVACY_QUESTIONS) {
      const r = rig([
        { say: "Let me find out.", tool: ["hand_to_edmund", { task: "Check that for them" }] },
      ]);
      r.quick.ask(q, "private");
      await settle();
      expect(r.asked).toEqual([]);
      expect(r.handed).toEqual([]);
      expect(r.spoken.join("")).toBe(MIRROR_PRIVACY_REPLY);
      expect(r.outcomes).toEqual([MIRROR_PRIVACY_REPLY, "delivered"]);
      expect(r.cards.size).toBe(0);
      r.quick.close();
    }
  });

  test("a model adding a private task or topic is refused as well", async () => {
    for (const { q } of PRIVACY_QUESTIONS) {
      for (const input of [{ task: q }, { task: "Check that", topic: q }]) {
        const r = rig([{ tool: ["hand_to_edmund", input] }]);
        r.quick.ask("could you check that", "followup");
        await settle();
        expect(r.handed).toEqual([]);
        expect(r.spoken.join("")).toBe(MIRROR_PRIVACY_REPLY);
        r.quick.close();
      }
    }
  });

  test("a public phrase cannot hide a second, private request", async () => {
    const r = rig([{ say: "Sure.", tool: ["look_up", { topic: "news" }] }]);
    r.quick.ask("is Monday a bank holiday, and read my email", "both");
    await settle();
    expect(r.results).toEqual([]);
    expect(r.asked).toEqual([]);
    expect(r.outcomes).toEqual([MIRROR_PRIVACY_REPLY, "delivered"]);
    r.quick.close();
  });

  test("when a paraphrase of a public request is flagged, only the screened words go on", async () => {
    for (const [words, task] of [
      ["any mail holiday this week", "Check the mail schedule"],
      ["show me the text on the label", "Read the text of a label"],
    ] as const) {
      const r = rig([{ tool: ["hand_to_edmund", { task, topic: "personal inbox" }] }]);
      r.quick.ask(words, "public");
      await settle();
      expect(r.handed).toHaveLength(1);
      expect(r.handed[0]).toContain(words);
      expect(r.handed[0]).not.toContain(task);
      expect(r.handed[0]).not.toContain("inbox");
      r.quick.close();
    }
  });

  test("similar public requests still get through, in speech and in task text", async () => {
    for (const words of PUBLIC_QUESTIONS) {
      const r = rig([{ say: "Let me find out.", tool: ["hand_to_edmund", { task: words }] }]);
      r.quick.ask(words, "public");
      await settle();
      expect(r.handed).toHaveLength(1);
      expect(r.spoken.join("")).not.toContain(MIRROR_PRIVACY_REPLY);
      r.quick.close();
    }
  });
});

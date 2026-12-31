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
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

/** A reply is words, a tool call, or words, a call and what comes after it. */
type Reply = string | { say?: string; tool: [QuickToolName, object]; after?: string };

function rig(replies: Reply[], timing: { now?: () => number; offline?: boolean } = {}) {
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
  const hold = { on: false, receipt: false };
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
        if (hold.receipt) {
          onText("", true);
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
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
    screens: {
      list: () => ["tides"],
      show: (name) => {
        if (name !== "tides") return { ok: false, onGlass: "" };
        cards.set("ready:tides", { id: "ready:tides" });
        return { ok: true, onGlass: "Tides" };
      },
    },
    host: {
      answeredQuietly: (_, reason) => {
        outcomes.push(reason);
      },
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
      if (timing.offline) throw new Error("Unavailable");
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

describe("the spoken answer", () => {
  test("a short id reads beyond the preview without a topic search", async () => {
    const r = rig([{ tool: ["look_up", { id: "c1" }], after: "Gate 12." }]);
    r.cards.set("board", {
      id: "board",
      component: "text_block",
      props: {
        title: "Departures",
        text: `${"Earlier departures. ".repeat(35)}Gate 12.`,
      },
    });
    r.quick.ask("Read the last gate on the departures board.", "one");
    await settle();
    expect(r.asked[0]).toContain("c1");
    expect(r.asked[0]).not.toContain("Gate 12");
    expect(r.results[0]).toContain("Gate 12");
    expect(r.spoken).toEqual(["Gate 12."]);
  });

  test("a stale id returns safe titles and cannot get reassigned after a reorder", async () => {
    const r = rig(["Pier 2."]);
    const card = (id: string, title: string, text: string) =>
      r.cards.set(id, { id, component: "text_block", props: { title, text } });
    card("out", "First", "Pier 1.");
    card("stay", "Second", "Pier 2.");
    card("private", "Restricted", "Medical records.");
    r.hold.on = true;
    r.quick.ask("Which pier does the second card show?", "one");
    await settle();
    r.cards.delete("out");
    card("in", "Third", "Pier 3.");
    const t = r.quick.tools();
    const titles = t.look_up({ id: "c1" }).text;
    expect(titles).toContain("c2 Second");
    expect(titles).toContain("c3 Third");
    expect(titles).not.toContain("Restricted");
    expect(t.look_up({ id: "c2" }).text).toContain("Pier 2.");
    expect(t.timer({ action: "start", minutes: 1 }).ok).toBe(false);
    r.go();
    await settle();
    expect(r.spoken).toEqual(["Pier 2."]);
  });

  test("a paraphrase gets one read-only retry for the exact value", async () => {
    const r = rig([
      { tool: ["look_up", { id: "c1" }], after: "The opening time is nine." },
      "9 am.",
    ]);
    r.cards.set("hours", {
      id: "hours",
      component: "text_block",
      props: { text: "Opening 9 am." },
    });
    r.quick.ask("Read the opening time.", "one");
    await settle();
    expect(r.spoken).toEqual(["9 am."]);
    expect(r.asked).toHaveLength(2);
  });

  test("an absent detail cannot be guessed from an unrelated card", async () => {
    const r = rig([{ tool: ["look_up", { id: "c1" }], after: "Pier 9." }]);
    r.cards.set("open", { id: "open", component: "text_block", props: { text: "Departures." } });
    r.cards.set("other", { id: "other", component: "text_block", props: { text: "Pier 9." } });
    r.quick.ask("What pier is on the departures card?", "one");
    await settle();
    expect(r.spoken).toEqual(["Let me check."]);
    expect(r.handed).toHaveLength(1);
    expect(r.handed[0]).toContain("What pier is on the departures card?");
    expect(r.handed[0]).not.toContain("Pier 9.");
    expect(r.quick.pending()).toBe(1);
  });

  test("a missing fee goes straight to the full session, without another guess", async () => {
    const r = rig([{ tool: ["look_up", { id: "c1" }], after: "MISSING" }]);
    r.cards.set("fares", { id: "fares", component: "text_block", props: { text: "Fares." } });
    r.quick.ask("How much for a bike?", "one");
    await settle();
    expect(r.asked).toHaveLength(1);
    expect(r.spoken).toEqual(["Let me check."]);
    expect(r.handed).toHaveLength(1);
    expect(r.handed[0]).toContain("How much for a bike?");
  });

  test("an unavailable session leaves no promise or pending task", async () => {
    const r = rig([{ tool: ["look_up", { id: "missing" }] }], { offline: true });
    r.quick.ask("What is the bike fare?", "one");
    await settle();
    expect(r.spoken).toEqual(["I don't have that."]);
    expect(r.handed).toEqual([]);
    expect(r.quick.pending()).toBe(0);
  });

  test("a preamble and a tangent never reach the speaker, even in small deltas", async () => {
    const r = rig([
      "I checked. The reading is 14.6 degrees. Would you like the history?",
      "The reading is 14.6 degrees.",
    ]);
    r.quick.ask("How hot is the water?", "one");
    await settle();
    expect(r.spoken.join("")).toBe("The reading is 14.6 degrees.");
    expect(r.outcomes).toEqual([r.spoken.join(""), "delivered"]);
  });

  test("a plain answer plays before the final receipt and is delivered only once", async () => {
    const r = rig(["It reads 6.4 volts."]);
    r.hold.receipt = true;
    r.quick.ask("What does the meter read?", "one");
    await settle();
    expect(r.spoken).toEqual(["It reads 6.4 volts."]);
    expect(r.outcomes).toEqual([]);
    r.go();
    await settle();
    expect(r.outcomes).toEqual(["It reads 6.4 volts.", "delivered"]);
    expect(r.spoken).toHaveLength(1);
  });

  test("a punchline can take a second sentence and room to land", async () => {
    const joke =
      "Why did the baker carry a ladder into the kitchen? The recipe said the dough needed to rise a little higher.";
    const r = rig([joke]);
    r.quick.ask("Tell me a baking joke.", "one");
    await settle();
    expect(r.asked).toHaveLength(1);
    expect(r.spoken).toEqual([joke]);
  });

  test("extra room for chat does not make a correction or hand-off longer", async () => {
    const text =
      "I assumed you wanted the original schedule, which meant I gave you the wrong gate, but the board says gate 4.";
    const r = rig([
      { tool: ["respond", { kind: "correction", text, mistake: true }] },
      "Gate 4.",
      {
        say: "I can certainly pass this along and have somebody take a look for you.",
        tool: ["hand_to_edmund", { task: "check for delays" }],
      },
    ]);
    r.cards.set("board", { id: "board", component: "text_block", props: { text: "Gate 4." } });
    r.quick.ask("The gate is wrong.", "one");
    await settle();
    expect(r.spoken).toEqual(["Sorry, Gate 4."]);
    r.quick.ask("Check for delays.", "two");
    await settle();
    expect(r.spoken.at(-1)).toBe("I'll pass that on.");
  });

  test("one long sentence gets a shorter version, preserving the number", async () => {
    const r = rig([
      "After checking the list of scheduled services I can confirm the last boat returns at 7:35 tonight from the dock just around the corner from the old station at the west end of the promenade.",
      "The last boat is at 7:35.",
    ]);
    r.quick.ask("When is the last boat?", "one");
    await settle();
    expect(r.spoken.join("")).toBe("The last boat is at 7:35.");
    expect(r.asked).toHaveLength(2);
  });

  test("a bad rewrite cannot change a number or run a tool", async () => {
    const original =
      "The gate opens at 6:15 for early arrivals and at 7:45 for everybody else with a ticket, including anyone who purchased a ticket from the box office or collected it from a kiosk by the entrance.";
    const r = rig([
      original,
      { say: "It opens at 7:30.", tool: ["timer", { minutes: 20, name: "" }] },
    ]);
    r.quick.ask("When does the gate open?", "one");
    await settle();
    expect(r.spoken.join("")).toBe("The full answer's on screen.");
    expect(JSON.stringify([...r.cards.values()])).toContain(original);
    expect(r.cards.size).toBe(1);
  });

  test("a second requested time cannot disappear at a sentence break", async () => {
    const r = rig(["Doors at 5. Music at 7."]);
    r.quick.ask("When do doors and music start?", "one");
    await settle();
    expect(r.spoken).toEqual(["Doors at 5. Music at 7."]);
  });

  test("a draft aside does not reach speech or the display", async () => {
    const r = rig([
      "Still here.\n\n(The clock says 11:15. I should keep this short.)",
      "Still here.",
    ]);
    r.quick.ask("You awake?", "one");
    await settle();
    expect(r.spoken).toEqual(["Still here."]);
    expect(r.cards.size).toBe(0);
  });

  test("a one-word sentence keeps its pause without splitting a decimal", async () => {
    const r = rig(["No. The sensor reads 2.4 volts."]);
    r.quick.ask("Is it above three volts?", "one");
    await settle();
    expect(r.spoken).toEqual(["No. The sensor reads 2.4 volts."]);
  });

  test("a visible change answers silently and a refusal checks what remains", async () => {
    const r = rig([
      { say: "Here it comes.", tool: ["show_screen", { name: "tides" }], after: "All set." },
      { tool: ["respond", { kind: "status", mistake: true }] },
      { tool: ["respond", { kind: "status" }] },
    ]);
    r.quick.ask("Show tides", "one");
    await settle();
    expect(r.outcomes).toEqual(["glass", "delivered"]);
    expect(r.spoken).toEqual([]);
    r.quick.ask("Nope, that wasn't my request.", "two");
    await settle();
    expect(r.spoken.join("")).toBe("Sorry, the tides screen is up.");
    r.cards.clear();
    r.quick.ask("No.", "three");
    await settle();
    expect(r.outcomes.at(-2)).toBe("That screen isn't up.");
    expect(r.asked[1]).toContain("The tides screen is up.");
    expect(r.asked[2]).toContain("That screen isn't up.");
  });

  test("the model can dismiss a request without speaking or calling another tool", async () => {
    const r = rig([{ say: "Sure.", tool: ["respond", { kind: "dismiss" }], after: "No worries." }]);
    r.quick.ask("Let's leave this for another day.", "one");
    await settle();
    expect(r.outcomes).toEqual(["dismiss", "delivered"]);
    expect(r.spoken).toEqual([]);
  });

  test("the last action is checked at reply time and locks out a conflicting write", async () => {
    let now = 10000;
    const r = rig([{ tool: ["timer", { name: "", minutes: 13 }] }, ""], { now: () => now });
    r.quick.ask("Set a thirteen minute timer", "one");
    await settle();
    const before = JSON.stringify([...r.cards]);
    now += 70000;
    r.hold.on = true;
    r.quick.ask("That isn't what I meant.", "two");
    const tools = r.quick.tools();
    expect(tools.respond({ kind: "status", mistake: true }).ok).toBe(true);
    expect(tools.timer({ minutes: 9, name: "" }).ok).toBe(false);
    r.go();
    await settle();
    expect(r.outcomes.at(-2)).toContain("11 minutes 50 seconds");
    expect(JSON.stringify([...r.cards])).toBe(before);
    r.quick.close();
  });

  test("a correction supplies a checked fact without a defense or unrelated action", async () => {
    const r = rig([
      {
        say: "I assumed you wanted a change.",
        tool: ["respond", { kind: "correction", text: "The board says gate 4." }],
        after: "I was sure.",
      },
    ]);
    r.cards.set("departures", {
      id: "departures",
      component: "text_block",
      props: { text: "Gate 4" },
    });
    r.quick.ask("You got the gate wrong.", "one");
    await settle();
    expect(r.asked[0]).toContain("Gate 4");
    expect([...r.cards.keys()]).toEqual(["departures"]);
    expect(r.spoken.join("")).toBe("The board says gate 4.");
  });

  test("a timer id selects the right deadline without changing focus or restoring it", async () => {
    let now = 10000;
    const r = rig(
      [
        { tool: ["timer", { action: "start", minutes: 14 }] },
        { tool: ["timer", { action: "start", minutes: 6 }] },
        { tool: ["respond", { kind: "status", id: "t1" }] },
        { tool: ["timer", { action: "clear", id: "t1" }] },
        { tool: ["respond", { kind: "status", id: "t1" }] },
        { tool: ["respond", { kind: "status", id: "t40" }] },
      ],
      { now: () => now },
    );
    const ask = async (words: string) => {
      r.quick.ask(words, "trial");
      await settle();
      return r.outcomes.at(-2);
    };
    await ask("Start fourteen minutes.");
    await ask("Another six minutes.");
    now += 83000;
    const before = JSON.stringify([...r.cards]);
    expect(await ask("Time left on the first one?")).toBe("It has 12 minutes 37 seconds left.");
    expect(JSON.stringify([...r.cards])).toBe(before);
    await ask("Cancel the first one.");
    const after = JSON.stringify([...r.cards]);
    expect(await ask("Where did the long one go?")).toContain("12 minutes 37 seconds");
    expect(await ask("Is the fourth one running?")).toBe("I can't find that timer.");
    expect(JSON.stringify([...r.cards])).toBe(after);
    r.quick.close();
  });

  test("an unsupported time on a correction cannot be spoken or overwrite the display", async () => {
    const r = rig([
      { tool: ["respond", { kind: "correction", text: "It closes at 9:15." }] },
      "It closes at 9:15.",
    ]);
    r.cards.set("schedule", {
      id: "schedule",
      component: "text_block",
      props: { text: "Closes at 8:30." },
    });
    r.quick.ask("Are you sure about that time?", "one");
    await settle();
    expect(r.spoken).toEqual(["Sorry, I can't verify that."]);
    expect(r.cards.size).toBe(1);
  });

  test("a status check without a recent action can recover a disputed fact", async () => {
    const r = rig([{ tool: ["respond", { kind: "status" }] }, "It's berth 4."]);
    r.cards.set("pier", { id: "pier", component: "text_block", props: { text: "Berth 4" } });
    r.quick.ask("That berth sounds wrong.", "one");
    await settle();
    expect(r.asked[1]).toContain("Berth 4");
    expect(r.spoken).toEqual(["It's berth 4."]);
    expect(r.cards.size).toBe(1);
  });

  test("the model chooses detail, independent of the wording of the question", async () => {
    const reply = "Air cools as it rises. Water starts to condense.";
    const brief = "Water condenses as rising air cools.";
    const r = rig([brief, { tool: ["respond", { kind: "detail", text: reply }] }]);
    r.quick.ask("Why do clouds form?", "one");
    await settle();
    r.quick.ask("I'm curious about the whole process.", "two");
    await settle();
    expect(r.outcomes).toEqual([brief, "delivered", reply, "delivered"]);
  });
});

describe("the quick voice", () => {
  test("only announces the timer the tool actually started", async () => {
    const r = rig([
      {
        say: "Eight minutes, starting now.",
        tool: ["timer", { minutes: 8, name: "pasta" }],
        after: "Done.",
      },
    ]);
    r.quick.ask("time the pasta", "one");
    await settle();
    expect(r.outcomes).toEqual(["8 minutes for pasta.", "delivered"]);
    expect(r.spoken.join("")).toBe("8 minutes for pasta.");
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
    expect(r.outcomes[0]).toBe("That screen isn't ready.");
    expect(r.spoken.join("")).toBe("That screen isn't ready.");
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
      "The egg one or the pasta one?",
      { say: "Done.", tool: ["timer", { action: "clear", id: "t2" }] },
    ]);
    const names = () =>
      [...r.cards.entries()]
        .filter(([id]) => id.startsWith("quick-timer-"))
        .map(([, card]) => (card as { props: { label: string } }).props.label);
    for (const words of [
      "set a three minute egg timer",
      "set a nine minute pasta timer",
      "stop the roast timer",
    ]) {
      r.quick.ask(words, words);
      await settle();
    }
    expect(names()).toEqual(["egg", "pasta"]);
    expect(r.outcomes.join(" ")).toContain("The egg one or the pasta one?");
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

  test("the full result stays on the glass when only the answer is read", async () => {
    const r = rig([flight]);
    r.quick.ask("Is the flight late?", "one");
    await settle();
    r.quick.started("work", r.jobs);
    r.quick.result("It's on time. Boarding starts soon. Tickets are still available.", "work");
    await settle();
    expect(r.announced).toEqual(["It's on time. Boarding starts soon."]);
    expect(JSON.stringify([...r.cards.values()])).toContain("Tickets are still available.");
  });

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

  test("one that works confirms its stored duration once", async () => {
    const r = await run("set an egg timer for three minutes", {
      say: "Three minutes for the egg.",
      tool: ["timer", { name: "egg", minutes: 3 }],
    });
    expect(r.spoken.join("")).toBe("3 minutes for egg.");
  });

  test("the model sees when no timers are running", async () => {
    const r = await run("how long is left on the timer", "There's no timer running.");
    expect(r.asked[0]).toContain("Timers now: none.");
    expect(r.outcomes[0]).toBe("There's no timer running.");
  });
});

describe("the quick voice's tools", () => {
  test("are served on this machine only, to whoever holds the key", async () => {
    const reply = () => ({ ok: true, text: "Done." });
    const server = serveQuickTools({
      respond: reply,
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
        params: { name: "timer", arguments: { action: "start", minutes: 5, name: "tea" } },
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
    const r = rig([{ say: "Sure.", tool: ["look_up", { id: "c1" }] }]);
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

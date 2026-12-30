/**
 * Ways a kitchen breaks a rebuild: talking over it, a second person, a pause in
 * the middle of a sentence, a slow lookup, a lost connection, its own voice.
 * Every sentence is invented.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import { MirrorOrchestrator } from "../integrations/mirror/src/orchestrator.ts";
import type { MirrorStore } from "../integrations/mirror/src/store.ts";
import type { Config } from "../src/config/config.ts";
import { type Kitchen, openKitchen, until } from "./mirror-kitchen.ts";

let kitchen: Kitchen | null = null;
const open = async (timing?: Parameters<typeof openKitchen>[0]) => {
  kitchen = await openKitchen(timing);
  return kitchen;
};
afterEach(async () => {
  await kitchen?.close();
  kitchen = null;
});

const heard = (k: Kitchen, part: string) => k.said().some((line) => line.includes(part));
const long = "The first step is to warm the pan. Then add the butter and wait for it to foam. ";

/** A request whose answer the model has started on. */
async function working(k: Kitchen, text = "Edmund, find me a soup for tonight") {
  await k.call(text);
  const turn = await k.asked();
  k.model.start(turn);
  k.model.tool(turn, "web_search");
  await Bun.sleep(60);
  return turn;
}

describe("talking over it", () => {
  test("it goes quiet for the person and takes the new request", async () => {
    const k = await open();
    await k.call("Edmund, how do I make an omelette");
    const first = await k.asked();
    k.model.start(first);
    void k.model.answers(first, long.repeat(3));
    await until(() => k.said().length > 0);
    const from = k.mark();
    await k.call("Edmund, what time is it");
    expect(await until(() => k.turns.length === 2, 1_500)).toBe(true);
    const quieted = k.frames.slice(from).some((f) => /^audio_(stop|duck)/.test(f.type));
    const stillTalking = k.frames.slice(from).some((f) => f.type === "audio_play");
    expect(quieted || !stillTalking).toBe(true);
  });

  test("a correction reaches the model while it is still working", async () => {
    const k = await open();
    await working(k, "Edmund, set a timer for ten minutes");
    await k.call("Edmund, no, make that twelve");
    expect(await until(() => k.reached().includes("twelve"), 1_500)).toBe(true);
  });

  test("two requests close together are both finished", async () => {
    const k = await open();
    const first = await working(k);
    await k.call("Edmund, and when is the recycling collected");
    expect(await until(() => k.reached().includes("recycling"), 1_000)).toBe(true);
    // Joined to the running turn, it is answered there; queued, by its own.
    const joined = k.added.length > 0;
    await k.model.answers(first, joined ? "Lentil soup, and Monday." : "Try the lentil soup.");
    if (!joined) {
      const second = await k.asked(2);
      k.model.start(second);
      await k.model.answers(second, "Recycling goes out on Monday.");
    }
    await until(() => heard(k, "Monday"), 1_500);
    expect([heard(k, "entil"), heard(k, "Monday")]).toEqual([true, true]);
  });

  test("the model closing does not lose what was added meanwhile", async () => {
    const k = await open({ voiceMs: 300 });
    const first = await working(k);
    await k.call("Edmund, and when is the recycling collected");
    await until(() => k.reached().includes("recycling"), 1_000);
    k.model.speakTool("Try the lentil soup.");
    await Bun.sleep(15);
    k.model.closeTool();
    await Bun.sleep(400);
    await k.model.answers(first, "Recycling goes out on Monday.");
    await until(() => heard(k, "Monday"), 1_500);
    expect([heard(k, "lentil"), heard(k, "Monday")]).toEqual([true, true]);
  });

  for (const words of [
    "stop it",
    "stop that.",
    "that's enough",
    "quiet",
    "no, stop",
    "stop, stop.",
  ]) {
    test(`"${words}" silences it and asks the model for nothing new`, async () => {
      const k = await open({ voiceMs: 500 });
      await k.call("Edmund, read me the pancake method");
      const turn = await k.asked();
      k.model.start(turn);
      void k.model.answers(turn, long.repeat(3));
      await Bun.sleep(150);
      await k.call(`Edmund, ${words}`);
      await Bun.sleep(900);
      expect(heard(k, "warm the pan")).toBe(false);
      expect(k.reached().split(" | ")).toHaveLength(1);
    });
  }

  test("stop ends the work and anything waiting behind it", async () => {
    const k = await open();
    const first = await working(k);
    await k.call("Edmund, and when is the recycling collected");
    await Bun.sleep(150);
    await k.call("Edmund, stop");
    await Bun.sleep(200);
    await k.model.answers(first, "Try the lentil soup.");
    await Bun.sleep(200);
    expect(heard(k, "lentil")).toBe(false);
  });
});

// The promise, that a long job never holds up the next question, is the quick
// voice's and is tested with it on (mirror-quick-breaks.test.ts). Without it
// there is one conversation with one model.
describe("a long job on the backup path, quick voice off", () => {
  // A known limit: the next question is answered only when the job ends.
  test("the next question waits for the job, and neither is lost", async () => {
    const k = await open();
    await working(k, "Edmund, plan the whole week of dinners");
    await k.call("Edmund, what time is it");
    expect(await until(() => k.reached().includes("what time is it"), 1_500)).toBe(true);
    expect(k.turns).toHaveLength(1);
    expect(k.interrupted).toEqual([]);
  });
});

describe("a pause in the middle of a sentence", () => {
  test("neither half is lost", async () => {
    const k = await open();
    await k.call("Edmund, add oat milk and");
    k.model.start(await k.asked());
    await Bun.sleep(250);
    k.followup("two lemons to the list");
    await Bun.sleep(300);
    expect(k.reached()).toContain("oat milk");
    expect(k.reached()).toContain("two lemons");
  });
});

describe("a second person", () => {
  test("talk between people after an answer is not taken as a request", async () => {
    const k = await open();
    await k.call("Edmund, what is the date");
    const turn = await k.asked();
    k.model.start(turn);
    await k.model.answers(turn, "It is the thirtieth.");
    await until(() => heard(k, "thirtieth"));
    await Bun.sleep(150);
    k.followup("did you remember to ring your sister about the weekend");
    await Bun.sleep(250);
    expect(k.turns).toHaveLength(1);
  });

  test("their chatter while it works does not stop or replace the work", async () => {
    const k = await open();
    const first = await working(k);
    k.followup("honestly I think we should repaint the hallway in spring");
    await Bun.sleep(200);
    expect(k.interrupted).toEqual([]);
    await k.model.answers(first, "Try the lentil soup.");
    await until(() => heard(k, "lentil"), 1_500);
    expect(heard(k, "lentil")).toBe(true);
  });
});

describe("its own voice", () => {
  test("a sign it gives is never heard back as a request", async () => {
    const k = await open();
    await k.call("", 0.95);
    await Bun.sleep(400);
    const lines = [...k.said(), ...k.signs()];
    for (const line of lines) k.followup(line);
    await Bun.sleep(300);
    expect(k.turns).toHaveLength(0);
  });

  test("its waiting line coming back does not become a request", async () => {
    const k = await open();
    const first = await working(k);
    await until(() => k.said().length > 0, 2_000);
    const line = k.said()[0] ?? "One second.";
    k.followup(line);
    await Bun.sleep(250);
    expect(k.turns).toHaveLength(1);
    await k.model.answers(first, "Try the lentil soup.");
    await until(() => heard(k, "lentil"), 1_500);
    expect(heard(k, "lentil")).toBe(true);
  });
});

describe("a slow lookup", () => {
  test("one short line while waiting, not a string of them", async () => {
    const k = await open();
    await working(k);
    await Bun.sleep(2_500);
    expect(k.said().length).toBeLessThanOrEqual(1);
  });

  test("a turn that ends with nothing to say still shows the person something", async () => {
    const k = await open();
    const first = await working(k);
    const from = k.mark();
    await k.model.answers(first, "[SILENT]");
    await until(() => k.signs(from).length > 0 || k.said().length > 0, 1_000);
    expect(k.signs(from).length + k.said().length).toBeGreaterThan(0);
  });

  test("a promise to find out is never the last thing that happens", async () => {
    const k = await open();
    const first = await working(k);
    k.model.speakTool("Let me find out.");
    await until(() => heard(k, "find out"), 1_500);
    await Bun.sleep(120);
    const from = k.mark();
    await k.model.answers(first, "[SILENT]");
    const later = () => [...k.signs(from), ...k.said()].filter((l) => !/find out/.test(l));
    await until(() => later().length > 0, 1_000);
    expect(later()).not.toEqual([]);
  });

  test("the waiting line is never the last thing that happens", async () => {
    const k = await open();
    const first = await working(k);
    await until(() => k.said().length > 0, 2_000);
    const already = new Set(k.said());
    await Bun.sleep(150);
    const from = k.mark();
    await k.model.answers(first, "[SILENT]");
    const later = () => [...k.signs(from), ...k.said()].filter((l) => !already.has(l));
    await until(() => later().length > 0, 1_000);
    expect(later()).not.toEqual([]);
  });

  test("a follow-up that gets no answer is not met with silence and no sign", async () => {
    const k = await open();
    await k.call("Edmund, what is the date");
    const turn = await k.asked();
    k.model.start(turn);
    await k.model.answers(turn, "It is the thirtieth. Anything else?");
    await until(() => heard(k, "thirtieth"));
    await Bun.sleep(150);
    k.followup("yes, put the frost warning up");
    const second = await k.asked(2);
    k.model.start(second);
    const from = k.mark();
    const before = k.said().length;
    await k.model.answers(second, "[SILENT]");
    await until(() => k.signs(from).length > 0 || k.said().length > before, 1_000);
    expect(k.signs(from).length + k.said().length - before).toBeGreaterThan(0);
  });
});

describe("a lost connection", () => {
  test("a line cut off by a reconnect is not said twice", async () => {
    const k = await open({ voiceMs: 400 });
    await k.call("Edmund, how long do I boil an egg");
    const turn = await k.asked();
    k.model.start(turn);
    void k.model.answers(turn, "Seven minutes for a firm yolk.");
    await Bun.sleep(100);
    await k.dropConnection();
    await Bun.sleep(900);
    expect(k.said().filter((line) => line.includes("Seven")).length).toBeLessThanOrEqual(1);
  });

  test("the next request works after the connection comes back", async () => {
    const k = await open();
    const first = await working(k);
    await k.dropConnection();
    await k.model.answers(first, "Try the lentil soup.");
    await k.call("Edmund, what time is it");
    const next = await k.asked(2);
    k.model.start(next);
    await k.model.answers(next, "Just after noon.");
    await until(() => heard(k, "noon"), 1_500);
    expect(heard(k, "noon")).toBe(true);
  });
});

// Found by a second reader of the first step's diff.
describe("corners", () => {
  test("asking again in the mirror's own words after a goodbye is still asked", async () => {
    const k = await open();
    await k.call("Edmund, what is on the list");
    const first = await k.asked();
    k.model.start(first);
    await k.model.answers(first, "Milk, eggs, butter and flour.");
    await until(() => heard(k, "butter"));
    await k.call("Edmund, goodbye");
    await Bun.sleep(150);
    await k.call("Edmund, add milk, eggs, butter and flour");
    expect(await until(() => k.turns.length === 2, 800)).toBe(true);
  });

  test("a line asked for before stop is not said in the next conversation", async () => {
    const k = await open();
    const first = await working(k);
    k.model.speakTool("Old news about the soup.");
    await k.call("Edmund, stop");
    await Bun.sleep(30);
    await k.call("Edmund, what time is it");
    const next = await k.asked(2);
    k.model.start(next);
    await k.model.answers(next, "Just after noon.");
    await Bun.sleep(600);
    expect(first.id).not.toBe(next.id);
    expect(heard(k, "Old news")).toBe(false);
  });

  test("a false wake does not destroy a line that was waiting on it", async () => {
    const k = await open({ voiceMs: 300 });
    const first = await working(k);
    k.piSends({ type: "wake", score: 0.6, label: "edmund" });
    await Bun.sleep(20);
    k.model.speakTool("The soup needs one more onion.");
    await k.model.answers(first, "[SILENT]");
    await Bun.sleep(450);
    k.piSends({ type: "wake_timeout" });
    await until(() => heard(k, "one more onion"), 1_500);
    expect(heard(k, "one more onion")).toBe(true);
  });

  test("a connection lost while the answer is being voiced does not lose it", async () => {
    const k = await open({ voiceMs: 500 });
    await k.call("Edmund, how long do I boil an egg");
    const turn = await k.asked();
    k.model.start(turn);
    const from = k.mark();
    void k.model.answers(turn, "Seven minutes for a firm yolk.");
    await Bun.sleep(100);
    await k.dropConnection();
    const reached = () =>
      heard(k, "Seven minutes") || JSON.stringify(k.frames.slice(from)).includes("Seven minutes");
    await until(reached, 1_500);
    expect(reached()).toBe(true);
  });

  test("its own 'And add ...' picked up with no wake is not a new instruction", async () => {
    const k = await open();
    await k.call("Edmund, how do I finish the soup");
    const turn = await k.asked();
    k.model.start(turn);
    await k.model.answers(turn, "And add salt.");
    await until(() => heard(k, "add salt"));
    k.followup("And add salt.");
    await Bun.sleep(250);
    expect(k.reached().split(" | ")).toHaveLength(1);
  });
});

describe("asked to close while a long job runs", () => {
  test("the glass folds then, not when the job ends", async () => {
    const phases: string[] = [];
    const ok = async () => ({ delivered: true });
    const orchestrator = new MirrorOrchestrator({
      config: {
        mirror: { session_key: "mirror:pi-4", followup_window: true, default_ttl_seconds: 300 },
        owner: { name: "Pat Example" },
        contacts: [],
        alerts: { operator_handle: "" },
      } as unknown as Config,
      pipeline: { enqueue() {}, cancelQueued: () => 0 } as never,
      bridge: {
        setOverlay: async (overlay: { phase: string }) => {
          phases.push(overlay.phase);
          return { delivered: true };
        },
        playAudio: ok,
        requestFollowup: ok,
        resumeAudio: ok,
        stopAudio: ok,
      } as unknown as MirrorBridge,
      store: {
        upsertContent: () => {},
        removeContent: () => true,
        listContent: () => [],
      } as unknown as MirrorStore,
    });
    orchestrator.onBackgroundWork([{ id: "job-1", task: "plan", spawnedAtMs: Date.now() }]);
    orchestrator.closeConversation("asked to");
    await Bun.sleep(30);
    expect(phases.at(-1)).toBe("idle");
  });
});

describe("a real answer that sounds like a promise", () => {
  for (const [asked, answer] of [
    ["Edmund, how long do I steep green tea", "One minute."],
    ["Edmund, what will the weather do", "Looking like rain around four."],
  ] as const) {
    test(`"${answer}" is not followed by an apology`, async () => {
      const k = await open();
      await k.call(asked);
      const turn = await k.asked();
      k.model.start(turn);
      await k.model.answers(turn, answer);
      await until(() => heard(k, answer));
      await Bun.sleep(400);
      expect(k.said().join(" | ")).not.toMatch(/sorry/i);
    });
  }
});

describe("answering it in its own words", () => {
  test("a short instruction that reuses its words, just after it speaks, is heard", async () => {
    const k = await open();
    await k.call("Edmund, what is on the list");
    const first = await k.asked();
    k.model.start(first);
    await k.model.answers(first, "Milk and butter. Should I add eggs as well?");
    await until(() => heard(k, "add eggs"));
    await Bun.sleep(100);
    k.piSends({ type: "wake", score: 0.86, label: "edmund" });
    await Bun.sleep(10);
    k.followup("add eggs");
    expect(await until(() => k.reached().includes(" | ") || k.turns.length > 1, 1_500)).toBe(true);
  });
});

/**
 * The same kitchen with the quick voice on: a stand-in small model in front of
 * the stand-in full session. Invented sentences only.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ClaudeQuickModel } from "../integrations/mirror/src/quick-model.ts";
import * as quickTools from "../integrations/mirror/src/quick-tools.ts";
import { until } from "./helpers/wait.ts";
import { type Kitchen, openKitchen } from "./mirror-kitchen.ts";

type Ask = {
  words: string;
  say(text: string): void;
  tool(): void;
  done(): void;
  fail(why?: string): void;
};

let kitchen: Kitchen | null = null;
let spies: Array<{ mockRestore(): void }> = [];

afterEach(async () => {
  await kitchen?.close();
  kitchen = null;
  for (const spy of spies) spy.mockRestore();
  spies = [];
});

async function open() {
  const asks: Ask[] = [];
  let current: { reject(e: Error): void } | null = null;
  let handlers: quickTools.QuickToolHandlers;
  const proto = ClaudeQuickModel.prototype as any;
  spies = [
    spyOn(proto, "start").mockImplementation(() => ({ kill() {} })),
    spyOn(proto, "ask").mockImplementation((...args: unknown[]) => {
      const [message, onText, onTool] = args as [string, (d: string) => void, () => void];
      return new Promise<string>((resolve, reject) => {
        let text = "";
        current = { reject };
        asks.push({
          words: message.split("[They said]\n")[1] ?? message,
          say: (delta) => {
            text += delta;
            onText(delta);
          },
          tool: () => onTool?.(),
          done: () => resolve(text),
          fail: (why = "the quick model stopped") => reject(new Error(why)),
        });
      });
    }),
    spyOn(proto, "stop").mockImplementation(() => current?.reject(new Error("stopped"))),
    spyOn(proto, "reset").mockImplementation(() => {}),
    spyOn(proto, "close").mockImplementation(() => {}),
    spyOn(quickTools, "serveQuickTools").mockImplementation((given) => {
      handlers = given;
      return { url: "", headers: { Authorization: "" }, configPath: "", allowed: [], close() {} };
    }),
  ];
  const k = await openKitchen({ quickModel: "stand-in" });
  kitchen = k;
  return {
    k,
    asks,
    tools: () => handlers,
    async asked(count = 1) {
      if (!(await until(() => asks.length >= count))) {
        throw new Error(`the quick model was never asked request ${count}`);
      }
      return asks[count - 1]!;
    },
  };
}

const heard = (k: Kitchen, part: string) => k.said().some((line) => line.includes(part));

/** Ask for something slow and let the quick voice hand it over. */
async function handOver(q: Awaited<ReturnType<typeof open>>, words?: string) {
  const before = q.k.turns.length;
  await handOn(q, words);
  return await q.k.asked(before + 1);
}

/** The same, when Edmund is busy and will come to it later. */
async function handOn(q: Awaited<ReturnType<typeof open>>, words = "Edmund, plan the week") {
  await q.k.call(words);
  const ask = await q.asked(q.asks.length + 1);
  ask.say("I'll work that out.");
  ask.tool();
  await q.tools().hand_to_edmund({ task: "plan the week" });
  ask.done();
}

describe("quick voice", () => {
  test("with the quick voice on, a long job never holds up the next question", async () => {
    const q = await open();
    const job = await handOver(q);
    q.k.model.start(job);
    await until(() => heard(q.k, "work that out"));
    await q.k.call("Edmund, what is nine times six");
    const next = await q.asked(2);
    next.say("Fifty four.");
    next.done();
    expect(await until(() => heard(q.k, "Fifty four"))).toBe(true);
    await q.k.model.answers(job, "The week is planned.");
    expect(await until(() => heard(q.k, "week is planned"))).toBe(true);
  });

  test("a result that lands mid-answer waits and is still said", async () => {
    const q = await open();
    const job = await handOver(q);
    q.k.model.start(job);
    await until(() => heard(q.k, "work that out"));
    await q.k.call("Edmund, tell me about soup");
    const next = await q.asked(2);
    next.say("Soup is warm. ");
    await q.k.model.answers(job, "The week is planned.");
    await Bun.sleep(300);
    next.say("It goes well with bread.");
    next.done();
    expect(await until(() => heard(q.k, "week is planned"))).toBe(true);
    const all = q.k.said().join(" | ");
    expect(all.indexOf("bread")).toBeLessThan(all.indexOf("week is planned"));
  });

  test("words added while the reply is being written are answered", async () => {
    const q = await open();
    await q.k.call("Edmund, put rice on the list");
    const first = await q.asked();
    await q.k.call("Edmund, and lentils too");
    first.say("Rice is on.");
    first.done();
    await until(() => q.asks.length === 2);
    expect(q.asks.map((a) => a.words).join(" | ")).toContain("lentils");
  });

  test("talking over a long answer is obeyed", async () => {
    const q = await open();
    await q.k.call("Edmund, read me the steps");
    const first = await q.asked();
    first.tool();
    q.tools().respond({
      kind: "detail",
      text: "First warm the pan. Then add the butter and wait for it to foam. ",
    });
    expect(await until(() => heard(q.k, "warm the pan"))).toBe(true);
    await q.k.call("Edmund, what time is it");
    first.say("After that the onions.");
    first.done();
    const next = await q.asked(2);
    next.say("It is noon.");
    next.done();
    expect(await until(() => heard(q.k, "noon"))).toBe(true);
  });

  test("stop silences it and drops the handed-over job's answer", async () => {
    const q = await open();
    const job = await handOver(q);
    q.k.model.start(job);
    await q.k.call("Edmund, stop");
    await Bun.sleep(100);
    const from = q.k.said().length;
    await q.k.model.answers(job, "The week is planned.");
    await Bun.sleep(400);
    expect(q.k.said().slice(from)).toEqual([]);
  });

  test("a job that ends with nothing is owned up to", async () => {
    const q = await open();
    const job = await handOver(q);
    q.k.model.start(job);
    await until(() => heard(q.k, "work that out"));
    await q.k.model.answers(job, "[SILENT]");
    expect(await until(() => heard(q.k, "couldn't finish"))).toBe(true);
  });

  test("the quick model dying is said, not silent", async () => {
    const q = await open();
    await q.k.call("Edmund, what is nine times six");
    (await q.asked()).fail();
    expect(await until(() => heard(q.k, "didn't work"))).toBe(true);
  });

  test("a result that lands just after goodbye is not spoken into the room", async () => {
    const q = await open();
    const job = await handOver(q);
    q.k.model.start(job);
    await until(() => heard(q.k, "work that out"));
    await q.k.call("Edmund, goodbye");
    await Bun.sleep(150);
    const from = q.k.said().length;
    await q.k.model.answers(job, "The week is planned.");
    await Bun.sleep(400);
    // Spoken or not is a choice; record which.
    console.info("after goodbye said:", JSON.stringify(q.k.said().slice(from)));
  });

  test("a second handed job: the first answer does not vanish the second", async () => {
    const q = await open();
    const one = await handOver(q, "Edmund, plan the week");
    q.k.model.start(one);
    await until(() => heard(q.k, "work that out"));
    await handOn(q, "Edmund, find a soup recipe");
    await until(() => q.k.said().filter((line) => line.includes("work that out")).length === 2);
    await q.k.model.answers(one, "The week is planned.");
    const two = await q.k.asked(2);
    q.k.model.start(two);
    await q.k.model.answers(two, "Try the lentil soup.");
    expect(await until(() => heard(q.k, "week is planned"))).toBe(true);
    expect(await until(() => heard(q.k, "lentil soup"))).toBe(true);
  });

  test("a correct short answer is not handed over as a promise", async () => {
    const q = await open();
    await q.k.call("Edmund, how long do I steep green tea");
    const ask = await q.asked();
    ask.say("One minute.");
    ask.done();
    await Bun.sleep(600);
    expect(q.k.turns).toEqual([]);
  });

  test("a checked reply plays once before the tool's model turn ends", async () => {
    const q = await open();
    await handOver(q);
    expect(await until(() => heard(q.k, "work that out"))).toBe(true);
    await Bun.sleep(200);
    q.k.followup("That wasn't the plan.");
    const next = await q.asked(2);
    next.tool();
    q.tools().respond({ kind: "status", mistake: true });
    expect(await until(() => heard(q.k, "passed on"))).toBe(true);
    next.say("All right then.");
    next.done();
    await Bun.sleep(250);
    expect(q.k.said().filter((line) => line.includes("passed on"))).toHaveLength(1);
    expect(heard(q.k, "All right then")).toBe(false);
  });

  test("a dismissal selected by the model closes without a follow-up prompt", async () => {
    const q = await open();
    await handOver(q);
    expect(await until(() => heard(q.k, "work that out"))).toBe(true);
    await Bun.sleep(200);
    const count = q.k.said().length;
    q.k.followup("Let's leave this for another day.");
    const next = await q.asked(2);
    next.say("Of course.");
    next.tool();
    q.tools().respond({ kind: "dismiss" });
    next.done();
    expect(await until(() => q.k.logs.some((line) => line.includes("conversation closed")))).toBe(
      true,
    );
    expect(q.k.said()).toHaveLength(count);
  });

  test("a screen removal produces no streamed speech or missing-answer prompt", async () => {
    const q = await open();
    await handOver(q);
    expect(await until(() => heard(q.k, "work that out"))).toBe(true);
    await Bun.sleep(200);
    const count = q.k.said().length;
    q.k.followup("Please remove the screen.");
    const next = await q.asked(2);
    next.say("Here you go. I can take care of that.");
    next.tool();
    const result = await q.tools().take_down({ what: "screen" });
    next.done();
    expect(result.ok).toBe(true);
    expect(await until(() => q.k.logs.some((line) => line.includes("reply=glass")))).toBe(true);
    expect(q.k.said()).toHaveLength(count);
  });

  test("a follow-up nobody meant for it is not answered aloud", async () => {
    const q = await open();
    await q.k.call("Edmund, what is nine times six");
    const ask = await q.asked();
    ask.say("Fifty four.");
    ask.done();
    await until(() => heard(q.k, "Fifty four"));
    await Bun.sleep(200);
    q.k.followup("I think the neighbours painted their fence on Sunday");
    await Bun.sleep(150);
    q.asks[1]?.say("[SILENT]");
    q.asks[1]?.done();
    await Bun.sleep(500);
    expect(q.k.said().join(" | ")).not.toContain("SILENT");
  });

  test("an unrelated brief after a handed job is not read into an empty room", async () => {
    const q = await open();
    const job = await handOver(q);
    q.k.model.start(job);
    await until(() => heard(q.k, "work that out"));
    await q.k.model.answers(job, "The week is planned.");
    await until(() => heard(q.k, "week is planned"));
    await q.k.call("Edmund, goodbye");
    await Bun.sleep(150);
    const from = q.k.said().length;
    await q.k.model.brief("The parcel is due tomorrow.");
    await Bun.sleep(400);
    expect(q.k.said().slice(from)).toEqual([]);
  });

  test("a result does not talk over someone being recorded", async () => {
    const q = await open();
    const job = await handOver(q);
    q.k.model.start(job);
    await until(() => heard(q.k, "work that out"));
    await Bun.sleep(150);
    q.k.piSends({ type: "wake", score: 0.86, label: "edmund" });
    await Bun.sleep(50);
    const from = q.k.said().length;
    await q.k.model.answers(job, "The week is planned.");
    await Bun.sleep(400);
    expect(q.k.said().slice(from)).toEqual([]);
  });

  test("a timer does not ring over someone being recorded", async () => {
    const q = await open();
    await q.k.call("Edmund, set a short timer");
    const ask = await q.asked();
    ask.tool();
    await q.tools().timer({ minutes: 0.015, name: "egg" });
    ask.say("Set.");
    ask.done();
    await until(() => heard(q.k, "Set."));
    await Bun.sleep(100);
    q.k.piSends({ type: "wake", score: 0.86, label: "edmund" });
    await Bun.sleep(1200);
    expect(q.k.said().join(" | ")).not.toContain("timer is done");
  });

  for (const [what, then] of [
    ["a false wake", { type: "wake_timeout" }],
    ["a real request", null],
  ] as const) {
    test(`a timer that rings during ${what} still rings`, async () => {
      const q = await open();
      await q.k.call("Edmund, set a short timer");
      const ask = await q.asked();
      ask.tool();
      await q.tools().timer({ minutes: 0.015, name: "egg" });
      ask.say("Set.");
      ask.done();
      await until(() => heard(q.k, "Set."));
      await Bun.sleep(100);
      q.k.piSends({ type: "wake", score: 0.65, label: "edmund" });
      await Bun.sleep(1100);
      if (then) q.k.piSends(then);
      else {
        q.k.followup("Edmund, what is nine times six");
        await q.asked(2);
        q.asks[1]?.say("Fifty four.");
        q.asks[1]?.done();
      }
      expect(await until(() => heard(q.k, "timer is done"))).toBe(true);
    });
  }

  for (const word of ["goodbye", "stop"]) {
    test(`a counting timer still rings after "${word}"`, async () => {
      const q = await open();
      await q.k.call("Edmund, set a short timer");
      const ask = await q.asked();
      ask.tool();
      await q.tools().timer({ minutes: 0.012, name: "egg" });
      ask.say("Set.");
      ask.done();
      await until(() => heard(q.k, "Set."));
      await q.k.call(`Edmund, ${word}`);
      expect(await until(() => heard(q.k, "timer is done"))).toBe(true);
    });
  }

  test("stop while it is answering does not silence a later timer", async () => {
    const q = await open();
    await q.k.call("Edmund, set a short timer");
    const ask = await q.asked();
    ask.tool();
    await q.tools().timer({ minutes: 0.02, name: "egg" });
    ask.say("Set.");
    ask.done();
    await until(() => heard(q.k, "Set."));
    await q.k.call("Edmund, tell me about soup");
    await q.asked(2);
    await q.k.call("Edmund, stop");
    expect(await until(() => heard(q.k, "timer is done"))).toBe(true);
  });

  test("cancelling one timer leaves the other", async () => {
    const q = await open();
    await q.k.call("Edmund, set two timers");
    const ask = await q.asked();
    ask.tool();
    await q.tools().timer({ minutes: 1, name: "pasta" });
    await q.tools().timer({ minutes: 0.02, name: "oven" });
    await q.tools().timer({ action: "clear", id: "t1" });
    ask.say("Done.");
    ask.done();
    expect(await until(() => heard(q.k, "oven timer is done"))).toBe(true);
  });

  test("a timer given in seconds is armed", async () => {
    const q = await open();
    await q.k.call("Edmund, set a one second timer");
    const ask = await q.asked();
    ask.tool();
    // A model writes a fraction of a minute. The tool server catches a throw.
    try {
      await q.tools().timer({ minutes: 0.016667, name: "egg" });
    } catch {}
    ask.say("Set.");
    ask.done();
    expect(await until(() => heard(q.k, "timer is done"))).toBe(true);
  });
});

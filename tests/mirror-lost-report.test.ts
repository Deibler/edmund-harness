/**
 * The Pi never says a piece of speech finished playing. The quick voice is on.
 * Invented sentences only.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ClaudeQuickModel } from "../integrations/mirror/src/quick-model.ts";
import * as quickTools from "../integrations/mirror/src/quick-tools.ts";
import { type Kitchen, openKitchen, until } from "./mirror-kitchen.ts";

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
async function handOver(q: Awaited<ReturnType<typeof open>>, words = "Edmund, plan the week") {
  const before = q.k.turns.length;
  await q.k.call(words);
  const ask = await q.asked(q.asks.length + 1);
  ask.say("I'll work that out.");
  ask.tool();
  await q.tools().hand_to_edmund({ task: "plan the week" });
  ask.done();
  return await q.k.asked(before + 1);
}

const rings = (k: Kitchen) => k.said().filter((line) => line.includes("timer is done")).length;

async function shortTimer(lose: "answer" | "ring") {
  const q = await open();
  await q.k.call("Edmund, set a short timer");
  const ask = await q.asked();
  ask.tool();
  if (lose === "answer") q.k.losePlaybackReports(1);
  await q.tools().timer({ minutes: 0.05, name: "egg" });
  ask.say("Set.");
  ask.done();
  await until(() => heard(q.k, "Set."));
  if (lose === "ring") q.k.losePlaybackReports(1);
  return q;
}

describe("a lost playback report", () => {
  test("for an answer: a three second timer still rings within twelve", async () => {
    const q = await shortTimer("answer");
    expect(await until(() => rings(q.k) >= 1, 12_000)).toBe(true);
  }, 20_000);

  test("for the ring: it rings again soon, and the next question is answered", async () => {
    const q = await shortTimer("ring");
    expect(await until(() => rings(q.k) >= 2, 16_000)).toBe(true);
    await q.k.call("Edmund, what is nine times six");
    const next = await q.asked(2);
    next.say("Fifty four.");
    next.done();
    expect(await until(() => heard(q.k, "Fifty four"), 3000)).toBe(true);
  }, 30_000);
});

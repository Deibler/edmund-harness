/**
 * How the mirror has failed real people, replayed with invented sentences.
 * What the numbers for "good" are: tests/mirror-good.md
 */
import { afterEach, describe, expect, test } from "bun:test";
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

describe("it finishes what it was asked", () => {
  test("a last line spoken just before Close is still heard", async () => {
    // Making speech takes 0.5 to 1.6 s on the real voice.
    const k = await open({ voiceMs: 700 });
    await k.call("Edmund, that will do for now");
    const turn = await k.asked();
    k.model.start(turn);
    k.model.speakTool("Right, the glass is yours.");
    await Bun.sleep(15);
    k.model.closeTool();
    await until(() => heard(k, "the glass is yours"), 2_000);
    expect(k.said()).toContain("Right, the glass is yours.");
  });

  test("stop still cuts a line that is being made, and the log says why", async () => {
    const k = await open({ voiceMs: 600 });
    await k.call("Edmund, list the planets");
    const turn = await k.asked();
    k.model.start(turn);
    k.model.speakTool("Mercury, Venus, Earth and the rest.");
    await Bun.sleep(400);
    await k.call("Edmund, stop");
    await Bun.sleep(900);
    expect(heard(k, "Mercury")).toBe(false);
    expect(k.logs.join("\n")).toMatch(/(suppress|drop|cut|discard)[^\n]*(stop|said|Mercury)/i);
  });

  test("a remark made while it works does not throw the work away", async () => {
    const k = await open();
    await k.call("Edmund, put the bread recipe on the glass");
    const work = await k.asked();
    k.model.start(work);
    k.model.tool(work, "web_search");
    await Bun.sleep(80);
    await k.call("Edmund, this is a trial call from the hallway");
    await Bun.sleep(150);
    expect(k.interrupted).toEqual([]);
    await k.model.answers(work, "The bread recipe is up.");
    await until(() => heard(k, "bread recipe is up"), 1_500);
    expect(heard(k, "bread recipe is up")).toBe(true);
  });

  test("stop does interrupt the work", async () => {
    const k = await open();
    await k.call("Edmund, put the bread recipe on the glass");
    k.model.start(await k.asked());
    await k.call("Edmund, stop");
    await until(() => k.interrupted.length > 0);
    expect(k.interrupted).toHaveLength(1);
  });

  test("an answer survives the connection dropping halfway", async () => {
    const k = await open();
    await k.call("Edmund, how long do I boil an egg");
    const turn = await k.asked();
    k.model.start(turn);
    await k.dropConnection();
    const from = k.mark();
    await k.model.answers(turn, "Seven minutes for a firm yolk.");
    const reached = () =>
      heard(k, "Seven minutes") || JSON.stringify(k.frames.slice(from)).includes("Seven minutes");
    await until(reached, 1_500);
    expect(reached()).toBe(true);
  });
});

describe("no wake or drop without a sign on the glass", () => {
  const sign = async (k: Kitchen, from: number) => {
    await until(() => k.signs(from).length > 0, 700);
    return k.signs(from).join(" | ");
  };

  test("woken for certain, but no words came back", async () => {
    const k = await open();
    const from = k.mark();
    await k.call("", 0.81);
    expect(await sign(k, from)).toMatch(/catch|hear|again/i);
  });

  test("woken, then nobody could be heard", async () => {
    const k = await open();
    const from = k.mark();
    await k.callThenSilence(0.82);
    expect(await sign(k, from)).toMatch(/catch|hear|again/i);
  });

  test("woken, then the words were taken as not meant for it", async () => {
    const k = await open();
    const from = k.mark();
    await k.call("You are looking very shiny today, you know that", 0.65);
    expect(await sign(k, from)).not.toBe("");
    expect(k.turns).toHaveLength(0);
  });

  test("the microphone is gone", async () => {
    const k = await open();
    const from = k.mark();
    // Wire name from the design in progress: the Pi reports `mic_missing`.
    k.piSends({ type: "mic_missing" });
    expect(await sign(k, from)).toMatch(/mic|can.t hear/i);
  });
});

describe("it wakes the first time", () => {
  // The Pi sends its score; losing it on the way in makes the Mac re-judge the
  // transcript, which drops a "hey Edmund" that was written down as "And".
  test("the Pi's score reaches the judge: a name heard as 'And' is answered", async () => {
    const k = await open();
    await k.call("And can you name three kinds of lentil", 0.62);
    expect((await k.asked()).text).toContain("kinds of lentil");
  });

  test("talk that only sounded like the name starts nothing", async () => {
    const k = await open();
    await k.call("So I told them we would be there by six", 0.55);
    await Bun.sleep(200);
    expect(k.turns).toHaveLength(0);
    expect(k.said()).toHaveLength(0);
  });

  test("its own answer coming back through the microphone starts nothing", async () => {
    const k = await open();
    await k.call("Edmund, what is on tonight");
    const turn = await k.asked();
    k.model.start(turn);
    const reply = "The library talk begins at seven and the doors open a little before.";
    await k.model.answers(turn, reply);
    await until(() => heard(k, "library talk"));
    await Bun.sleep(100);
    k.followup("library talk begins at seven and the doors open a little before");
    await Bun.sleep(200);
    expect(k.turns).toHaveLength(1);
  });
});

describe("it answers soon", () => {
  test("the Mac adds under 300 ms to hearing, thinking and speaking", async () => {
    const k = await open({ heardMs: 250, voiceMs: 500 });
    const began = Date.now();
    await k.call("Edmund, what day is it");
    const turn = await k.asked();
    k.model.start(turn);
    await Bun.sleep(400);
    void k.model.answers(turn, "It is Saturday.");
    await until(() => heard(k, "Saturday"));
    const first = k.frames.find((f) => f.type === "audio_play")!.at;
    expect(first - began).toBeLessThan(250 + 400 + 500 + 300);
  });

  test("a long answer starts being spoken while it is still being written", async () => {
    const k = await open();
    await k.call("Edmund, tell me about owls");
    const turn = await k.asked();
    k.model.start(turn);
    k.model.writes(turn, "Owls hunt mostly by ear. ");
    for (let i = 0; i < 8; i += 1) {
      k.model.writes(turn, "Their face feathers funnel quiet sounds toward each ear opening. ");
    }
    await until(() => heard(k, "by ear"), 1_000);
    expect(heard(k, "by ear")).toBe(true);
  });

  test("a slow lookup is not two seconds of silence", async () => {
    const k = await open();
    await k.call("Edmund, when does the hardware shop close");
    const turn = await k.asked();
    k.model.start(turn);
    k.model.tool(turn, "web_search");
    await until(() => k.said().length > 0, 2_000);
    expect(k.said()).not.toHaveLength(0);
  });
});

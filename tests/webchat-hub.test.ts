/** What of an unfinished reply is shown while it is written, and what is looked at first. */
import { expect, test } from "bun:test";
import { LiveHub } from "../src/webchat/hub.ts";
import { inItsOwnTime, ranFor } from "./helpers/clock.ts";

inItsOwnTime();

const KEY = "imessage:dm:+15550100001";
const SECRET = "canary-value-0123456789";
const SECRETS = [SECRET, "BEGIN PRIVATE KEY"];
const settled = () => Bun.sleep(80);

function open(stepsOnly = false) {
  const looked: number[] = [];
  const hub = new LiveHub({
    presentable: (_key, text, unchecked) => {
      looked.push(unchecked.length);
      return SECRETS.some((s) => unchecked.includes(s)) ? null : text;
    },
  });
  let shown = "";
  const steps: string[] = [];
  hub.follow(KEY, (e) => {
    if (e.type === "text") shown = shown.slice(0, e.from) + e.text;
    if (e.type === "turn" && e.turn) steps.push(...e.turn.steps.map((s) => s.label));
  });
  hub.start(KEY, "t1", "website", stepsOnly);
  return { hub, looked, steps, shown: () => shown };
}

test("a secret is found however much was written after it since the last look", async () => {
  const { hub, shown } = open();
  hub.text(KEY, `${SECRET} ${"and so on ".repeat(1_500)}`);
  await settled();
  expect(shown()).toBe("");
  hub.end(KEY);
});

test("a secret written across two looks is found, and the rest is not read again each time", async () => {
  const { hub, looked, shown } = open();
  hub.text(KEY, "and so on ".repeat(5_000));
  await settled();
  hub.text(KEY, `it is ${SECRET.slice(0, 9)}`);
  await settled();
  expect(shown().length).toBeGreaterThan(50_000);
  hub.text(KEY, `${SECRET.slice(9)} there `);
  await settled();
  expect(shown()).toBe("");
  expect(looked[0]).toBe(50_000);
  expect(Math.max(...looked.slice(1))).toBeLessThan(9_000);
  hub.end(KEY);
});

test("one with a space in it is found when that is where a look ended", async () => {
  const { hub, shown } = open();
  hub.text(KEY, "here: -----BEGIN PRIVATE ");
  await settled();
  expect(shown()).toBe("here: -----BEGIN PRIVATE ");
  hub.text(KEY, "KEY----- MIIE ");
  await settled();
  expect(shown()).toBe("");
  hub.end(KEY);
});

test("a long run without a space does not hold everyone up", async () => {
  const { hub, shown } = open();
  const run = "あ".repeat(60_000);
  hub.text(KEY, `so ${run}`);
  await settled();
  expect(shown()).toBe("so ");
  hub.text(KEY, " o");
  const before = ranFor();
  await settled();
  // Processor time: the clock here moves only when there is nothing to do.
  expect((ranFor() - before) / 1_000).toBeLessThan(500);
  expect(shown()).toBe(`so ${run} `);
  // The last word is shown once something else begins.
  hub.activity(KEY, "responding");
  hub.activity(KEY, "thinking");
  expect(shown()).toBe(`so ${run} o`);
  hub.end(KEY);
});

test("a turn nobody's message started shows its steps and none of its words", async () => {
  const { hub, looked, steps, shown } = open(true);
  hub.activity(KEY, "working", "searching the web");
  hub.text(KEY, "They need not know this. KEEP_QUIET ");
  await settled();
  hub.activity(KEY, "responding");
  hub.activity(KEY, "thinking");
  expect(steps).toContain("searching the web");
  expect(shown()).toBe("");
  expect(looked).toEqual([]);
  hub.end(KEY);
});

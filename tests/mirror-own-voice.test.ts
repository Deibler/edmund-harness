/**
 * Its own voice, picked up as a wake while it is still talking. Invented
 * sentences only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "./helpers/wait.ts";
import { type Kitchen, openKitchen } from "./mirror-kitchen.ts";

let kitchen: Kitchen | null = null;
afterEach(async () => {
  await kitchen?.close();
  kitchen = null;
});

/** Ask, then leave the answer playing. */
async function talking(line: string) {
  const k = await openKitchen();
  kitchen = k;
  await k.call("Edmund, how do I finish the soup");
  const turn = await k.asked();
  k.model.start(turn);
  k.losePlaybackReports(1);
  await k.model.answers(turn, line);
  await until(() => k.said().some((s) => s.includes(line.slice(0, 12))));
  return k;
}

describe("a scored wake while it is talking", () => {
  for (const line of ["And add two teaspoons of salt.", "And set the oven to four hundred."]) {
    test(`is not a request when the words are its own: ${line}`, async () => {
      const k = await talking(line);
      await k.call(line);
      await Bun.sleep(300);
      expect(k.reached().split(" | ")).toHaveLength(1);
    });
  }

  test("is still a request when a person says the name over it", async () => {
    const k = await talking("And add two teaspoons of salt.");
    await k.call("Edmund, add two teaspoons of salt to the list");
    expect(await until(() => k.reached().includes("to the list"))).toBe(true);
  });

  test("is still a request when a person says something else", async () => {
    const k = await talking("And add two teaspoons of salt.");
    await k.call("what time is it");
    expect(await until(() => k.reached().includes("what time is it"))).toBe(true);
  });
});

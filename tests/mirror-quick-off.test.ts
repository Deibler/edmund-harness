/**
 * With no quick voice set, a question asked during a long job is folded into the
 * job: kept, not interrupted, and answered only when the job ends. This pins the
 * first two. mirror-breaks "does not hold up the next question" holds the bar.
 * Invented sentences only.
 */
import { expect, test } from "bun:test";
import { until } from "./helpers/wait.ts";
import { openKitchen } from "./mirror-kitchen.ts";

test("quick voice off: a question during a long job is kept and the job is not thrown away", async () => {
  const k = await openKitchen();
  try {
    await k.call("Edmund, plan the whole week of dinners");
    const job = await k.asked();
    k.model.start(job);
    k.model.tool(job, "Bash");
    await k.call("Edmund, what time is it");
    expect(await until(() => k.reached().includes("what time is it"))).toBe(true);
    expect(k.interrupted).toEqual([]);
  } finally {
    await k.close();
  }
});

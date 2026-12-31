/**
 * Results that come in while a conversation is busy are handled by one turn.
 *
 * On 2026-12-27, 48 results fired behind one turn of 87 minutes and each ran
 * as a turn of its own, reading the whole conversation again.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MERGED_HEAD, NEWS_HEAD } from "../src/agents/messages.ts";
import { CronStore, fireIdOf } from "../src/cron/store.ts";
import type { CronJob } from "../src/cron/types.ts";
import { classifyEvent, withWaitingResults } from "../src/scheduler/fire.ts";
import { type FireContext, Scheduler } from "../src/scheduler/scheduler.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const root = mkdtempSync(join(tmpdir(), "waiting-results-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const A = "imessage:dm:+15550108061";
const B = "imessage:dm:+15550108062";
let n = 0;
let store: CronStore;
beforeEach(() => {
  store = new CronStore(join(root, `data-${++n}`));
});

let clock = 0;
const due = (systemEvent: string, sessionKey = A, over: object = {}) =>
  store.create({
    sessionKey,
    systemEvent,
    schedule: { kind: "once", atMs: Date.now() - 10_000 + clock++ },
    ...over,
  });
const result = (id: string) => `${NEWS_HEAD}.\n\n${id} priced the crane.`;
const tick = () => Bun.sleep(15);

/** A scheduler whose fires end when told to. */
function running(opts = { start: true }) {
  const turns: { event: string; fires: string[]; end: () => void }[] = [];
  const scheduler = new Scheduler({
    store,
    onFire: (job: CronJob, context: FireContext) =>
      new Promise<void>((end) => {
        const t = withWaitingResults(job, context.cutOff ? undefined : context.takeWaiting);
        turns.push({ event: t.job.systemEvent, fires: t.fires, end });
      }),
  });
  if (opts.start) scheduler.start();
  return { scheduler, turns };
}
const onRecord = () => store.firesInFlight().map((f) => f.fireId);

describe("results waiting behind a running turn", () => {
  test("are one turn, in order, and nothing is run twice", async () => {
    due("Reminder: a long job");
    const jobs = ["agent_1", "agent_2", "agent_3"].map((id) => due(result(id)));
    const { scheduler, turns } = running();
    await tick();
    expect(turns).toHaveLength(1);
    turns[0]!.end();
    await tick();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.event).toStartWith(`${MERGED_HEAD} (3).`);
    const at = ["agent_1", "agent_2", "agent_3"].map((id) => turns[1]!.event.indexOf(id));
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(at).not.toContain(-1);
    expect(classifyEvent(turns[1]!.event)).toBe("agent-news");
    expect(turns[1]!.fires).toEqual(jobs.map(fireIdOf));
    // On record until the turn that took them in ends: a restart loses none.
    expect(onRecord().sort()).toEqual(jobs.map(fireIdOf).sort());
    turns[1]!.end();
    await tick();
    expect(turns).toHaveLength(2);
    expect(onRecord()).toEqual([]);
    scheduler.stop();
  });

  test("a stop in the middle leaves every one of them for the next start", async () => {
    due("Reminder: a long job");
    const jobs = ["agent_1", "agent_2"].map((id) => due(result(id)));
    const { scheduler, turns } = running();
    await tick();
    turns[0]!.end();
    await tick();
    scheduler.stop();
    turns[1]!.end();
    await tick();
    expect(onRecord().sort()).toEqual(jobs.map(fireIdOf).sort());
  });

  test("a reminder keeps its own turn, and so do another conversation's results", async () => {
    due("Reminder: a long job");
    due(result("agent_1"));
    due("Reminder: water the plants");
    due(result("agent_2"));
    due(result("agent_3"), A, { context: "fresh" });
    due(result("agent_9"), B);
    const { scheduler, turns } = running();
    for (let i = 0; i < 12; i++) {
      await tick();
      for (const t of turns) t.end();
    }
    const events = turns.map((t) => t.event);
    expect(events.filter((e) => e.startsWith(MERGED_HEAD))).toHaveLength(1);
    expect(events).toContain("Reminder: water the plants");
    expect(events.filter((e) => e.includes("agent_3"))).toEqual([result("agent_3")]);
    expect(events.filter((e) => e.includes("agent_9"))).toEqual([result("agent_9")]);
    expect(events).toHaveLength(5);
    scheduler.stop();
  });

  test("one that a restart cut off runs alone: what is said about that is said to it only", async () => {
    const [first, cut, later] = ["agent_1", "agent_2", "agent_3"].map((id) => due(result(id)));
    const { scheduler, turns } = running({ start: false });
    scheduler.relaunch(first!, { cutOff: true });
    scheduler.relaunch(cut!, { cutOff: true });
    scheduler.relaunch(later!, { cutOff: false });
    for (let i = 0; i < 6; i++) {
      await tick();
      for (const t of turns) t.end();
    }
    expect(turns.map((t) => t.event)).toEqual([
      result("agent_1"),
      result("agent_2"),
      result("agent_3"),
    ]);
    // Nor is it taken in by one that was not.
    const [a, b, c] = ["agent_4", "agent_5", "agent_6"].map((id) => due(result(id)));
    scheduler.relaunch(a!, { cutOff: false });
    scheduler.relaunch(b!, { cutOff: true });
    scheduler.relaunch(c!, { cutOff: false });
    for (let i = 0; i < 6; i++) {
      await tick();
      for (const t of turns) t.end();
    }
    const [merged, alone] = turns.slice(3).map((t) => t.event);
    expect(merged).toContain("agent_6");
    expect(merged).not.toContain("agent_5");
    expect(alone).toBe(result("agent_5"));
    scheduler.stop();
  });
});

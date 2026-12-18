import { expect, test } from "bun:test";
import { getRecentMessages } from "../src/imessage/history.ts";
import { PersonMaintainer } from "../src/persona/maintainer-observer.ts";
import { maintenanceHistory, reviewedThrough, runMaintenance } from "../src/persona/maintainer.ts";

test("maintenance reads the matching SMS transcript without asking Messages, and excludes guest profiles", async () => {
  const ids: string[] = [];
  const deps = {
    chatDb: {} as never,
    sms: {
      history: (id: string) => {
        ids.push(id);
        return [];
      },
      groupInfo: () => null,
    },
  };
  for (const key of ["sms:dm:+15550100002", "sms:group:CH12345"])
    maintenanceHistory(key, "ignored", 10, deps);
  expect(ids).toEqual(["+15550100002", "CH12345"]);
  const skipped = await runMaintenance("imessage:dm:+15550100002", {
    config: { people_maintainer: { enabled: true } },
    isExcludedSession: () => true,
  } as never);
  expect(skipped).toEqual({ ok: false, reason: "excluded session" });
});

test("an SMS recording stays with the matching inbound line", () => {
  const lines = maintenanceHistory("sms:dm:+15550100002", "sms:+15550100002", 3, {
    chatDb: {} as never,
    voice: new Map([["sms-SM123", "Meet on Friday"]]),
    sms: {
      history: () =>
        [
          { fromMe: false, msgGuid: "sms-SM123", text: "Weekly meeting" },
          { fromMe: true, text: "OK" },
        ] as never,
      groupInfo: () => null,
    },
  });
  expect(lines.map((l) => l.text)).toEqual(["Weekly meeting Meet on Friday", "OK"]);
});

test("the last reply inside the cooldown gets one pass at the first eligible time", async () => {
  const key = "imessage:dm:+15550100000";
  let now = 1_000_000;
  const calls: number[] = [];
  let trigger = () => {};
  let delay = 0;
  const p = new PersonMaintainer(
    { config: { people_maintainer: { enabled: true, min_interval_minutes: 10 } } } as never,
    async () => {
      calls.push(now);
      return { ok: false, reason: "test" };
    },
    {
      now: () => now,
      defer: (fn, ms) => {
        trigger = fn;
        delay = ms;
        const timer = setTimeout(() => {}, 10_000);
        clearTimeout(timer);
        return timer;
      },
    },
  );
  await p.runNow(key);
  p.onMainReplied(key);
  expect(delay).toBe(600_000);
  now += 599_000;
  p.onMainReplied(key);
  expect(delay).toBe(1_000);
  expect(calls).toHaveLength(1);
  expect(now + delay).toBe(1_600_000);
  now += delay;
  trigger();
  expect(calls).toEqual([1_000_000, 1_600_000]);
  p.stop();
});

test("the maintenance cursor cannot cover another arrival while the model is working", () => {
  const history = [
    { timestampMs: 10, fromMe: false },
    { timestampMs: 14, fromMe: true },
  ];
  const cursor = reviewedThrough(11, history);
  history.push({ timestampMs: 20, fromMe: false });
  expect(cursor).toBe(10);
  expect(reviewedThrough(11, history)).toBe(11);
  expect(reviewedThrough(20, history)).toBe(20);
});

test("a voice-only inbound appears in the deferred reader under its own message ID", () => {
  const db = {
    query: () => ({
      all: () => [{ msg_guid: "abc", row_id: 8, from_me: 0, text: "", date_ns: 5000000 }],
    }),
  } as never;
  const voice = new Map([
    ["abc", "the venue moved to Brighton"],
    ["other", "irrelevant"],
  ]);
  expect(getRecentMessages(db, "group", 10, 3, voice).map((m) => m.text)).toEqual([
    "the venue moved to Brighton",
  ]);
  expect(getRecentMessages(db, "group", 10, 3)).toEqual([]);
});

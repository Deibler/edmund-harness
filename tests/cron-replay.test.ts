/**
 * A scheduled turn that was running when the daemon stopped.
 *
 * A job is marked fired before its turn runs, so that a daemon that dies
 * mid-turn does not fire it again at every start. On its own that lost the
 * fire: over the 25 days to 2026-11-29, 1 of 2,099 fires was cut off by a
 * restart and never handled. The store now keeps every fire on record from
 * the moment it is handed on until it ends, and the next start launches
 * again whatever is still there.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronStore, type FireInFlight, fireIdOf } from "../src/cron/store.ts";
import type { CronJob } from "../src/cron/types.ts";
import { BROWN_NOSE_PREFIX } from "../src/ghost/queue.ts";
import { MAX_FIRE_REPLAYS, replayCutOffFires, whyNotReplayed } from "../src/scheduler/replay.ts";
import { type FireContext, Scheduler } from "../src/scheduler/scheduler.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const DM = "imessage:dm:+15550104001";
let dir: string;
let store: CronStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cron-replay-"));
  store = new CronStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const tick = () => Bun.sleep(10);
const due = (systemEvent: string, sessionKey = DM) =>
  store.create({ sessionKey, systemEvent, schedule: { kind: "once", atMs: Date.now() - 1_000 } });

/**
 * One daemon's life: a scheduler on the shared store whose turns never end,
 * as a turn that a stop cuts off never does. `began` is what the fire path
 * does once the model has the event.
 */
function daemon(opts: { began?: boolean } = {}) {
  const fired: Array<[string, Pick<FireContext, "cutOff">]> = [];
  const scheduler = new Scheduler({
    store,
    onFire: (job, context) => {
      fired.push([job.id, { cutOff: context.cutOff }]);
      if (opts.began !== false) store.fireBegan(fireIdOf(job));
      return new Promise<void>(() => {});
    },
  });
  const outcome = replayCutOffFires({
    store,
    relaunch: (job, context) => scheduler.relaunch(job, context),
  });
  scheduler.start();
  return { fired, outcome, stop: () => scheduler.stop() };
}

describe("the store's record of fires in flight", () => {
  test("a job is marked fired and put on record in one step, as it was when it fired", () => {
    const job = due("Reminder: take the bins out");
    store.claimFire(job, Date.now());

    expect(store.get(job.id)?.status).toBe("done");
    const [fire] = store.firesInFlight();
    expect(fire).toMatchObject({ fireId: fireIdOf(job), replays: 0, began: false, ran: false });
    expect(fire?.job).toEqual(job);
  });

  test("a recurring job is on record once per occurrence, each as it was then", () => {
    const hourly = store.create({
      sessionKey: DM,
      systemEvent: "Check the tide table",
      schedule: { kind: "cron", expr: "0 * * * *" },
      gracePeriodMs: 30 * 60_000,
    });
    const next = store.claimFire(hourly, hourly.nextFireMs);
    store.claimFire(next, next.nextFireMs);

    const fires = store.firesInFlight();
    expect(fires.map((f) => f.job.nextFireMs)).toEqual([hourly.nextFireMs, next.nextFireMs]);
    expect(new Set(fires.map((f) => f.fireId)).size).toBe(2);
    expect(fires[0]?.job.gracePeriodMs).toBe(30 * 60_000);
  });

  test("what the fire path notes is what the next start reads", () => {
    const job = due("Reminder: call the vet");
    store.claimFire(job, Date.now());
    const id = fireIdOf(job);

    store.fireBegan(id);
    expect(store.firesInFlight()[0]).toMatchObject({ began: true, ran: false, replays: 0 });
    store.fireRan(id);
    store.countReplay(id);
    expect(store.firesInFlight()[0]).toMatchObject({ began: true, ran: true, replays: 1 });
    store.endFire(id);
    expect(store.firesInFlight()).toEqual([]);
  });

  test("a record that cannot be read is removed, since it can never be launched", () => {
    const job = due("Reminder: water the plants");
    store.claimFire(job, Date.now());
    const raw = new Database(join(dir, "db", "cron.db"));
    raw.query("UPDATE fires_in_flight SET job_json = ?").run('{"id":"x","schedule":"never"}');
    raw.close();

    expect(store.firesInFlight()).toEqual([]);
    expect(store.firesInFlight()).toEqual([]);
    const check = new Database(join(dir, "db", "cron.db"), { readonly: true });
    expect(check.query("SELECT count(*) AS n FROM fires_in_flight").get()).toEqual({ n: 0 });
    check.close();
  });
});

describe("a scheduled turn cut off by the daemon stopping", () => {
  test("is launched again at the next start, told that it had begun, and fired once only", async () => {
    const job = due("News from your helpers. The tide chart is in your sandbox.");
    const first = daemon();
    await tick();
    expect(first.fired).toEqual([[job.id, { cutOff: false }]]);
    first.stop();

    const second = daemon();
    await tick();
    expect(second.outcome).toEqual({ replayed: [job.id], dropped: [] });
    expect(second.fired).toEqual([[job.id, { cutOff: true }]]);
    // The job itself is done: the start did not fire it as due as well.
    expect(store.get(job.id)?.status).toBe("done");
    expect(store.firesInFlight()[0]?.replays).toBe(1);
    second.stop();
  });

  test("that was only queued when the daemon stopped is launched as if for the first time", async () => {
    const job = due("Reminder: the meeting moved to 3");
    const first = daemon({ began: false });
    await tick();
    first.stop();

    const second = daemon();
    await tick();
    expect(second.fired).toEqual([[job.id, { cutOff: false }]]);
    second.stop();
  });

  test("ends the usual way once its turn does, and no later start sees it", async () => {
    const job = due("Reminder: renew the parking permit");
    const first = daemon();
    await tick();
    first.stop();

    let handled = 0;
    const scheduler = new Scheduler({
      store,
      onFire: () => {
        handled += 1;
      },
    });
    replayCutOffFires({ store, relaunch: (j, c) => scheduler.relaunch(j, c) });
    scheduler.start();
    await tick();
    scheduler.stop();
    expect(handled).toBe(1);
    expect(store.firesInFlight()).toEqual([]);

    const third = daemon();
    await tick();
    expect(third.outcome).toEqual({ replayed: [], dropped: [] });
    expect(third.fired).toEqual([]);
    expect(store.get(job.id)?.status).toBe("done");
    third.stop();
  });

  test("is given up on after being cut off again and again, since its own turn may be why", async () => {
    const job = due("Background tool job bg_1 finished: exit 0");
    const launches: string[] = [];
    // The start it first fired in, and every start after: each one cuts it off.
    for (let start = 0; start < MAX_FIRE_REPLAYS + 3; start += 1) {
      const life = daemon();
      await tick();
      launches.push(...life.fired.map(([id]) => id));
      life.stop();
    }
    expect(launches).toEqual(Array(1 + MAX_FIRE_REPLAYS).fill(job.id));
    expect(store.firesInFlight()).toEqual([]);
  });
});

describe("which cut-off fires are launched again", () => {
  const fire = (over: Partial<FireInFlight> & { systemEvent?: string } = {}): FireInFlight => ({
    fireId: "job_1@1",
    job: { systemEvent: over.systemEvent ?? "Reminder: stand up" } as CronJob,
    firedMs: 1,
    replays: 0,
    began: true,
    ran: false,
    ...over,
  });

  test("a reminder, a result and the model's own poke are", () => {
    for (const systemEvent of [
      "Reminder: stand up",
      "News from your helpers.",
      "Background tool job bg_9 finished.",
      "Self-poke: check whether the build passed",
      "[Retry 1/3] Reminder: stand up",
    ]) {
      expect(whyNotReplayed(fire({ systemEvent }))).toBeNull();
    }
  });

  test("a turn that had run to its end is not: only delivery was left, and a second turn would say it twice", () => {
    expect(whyNotReplayed(fire({ ran: true }))).toContain("run to its end");
  });

  test("a nudge and a recovery check are not: what made them makes them again when they are still wanted", () => {
    expect(whyNotReplayed(fire({ systemEvent: `${BROWN_NOSE_PREFIX} {"k":1}` }))).not.toBeNull();
    expect(
      whyNotReplayed(fire({ systemEvent: "[System recovery check: an unanswered message]" })),
    ).not.toBeNull();
  });

  test("a fire already launched again the allowed number of times is not", () => {
    expect(whyNotReplayed(fire({ replays: MAX_FIRE_REPLAYS - 1 }))).toBeNull();
    expect(whyNotReplayed(fire({ replays: MAX_FIRE_REPLAYS }))).toContain("cut off");
  });

  test("a fire that is not launched again is taken off the record, so no later start asks again", () => {
    const job = due(`${BROWN_NOSE_PREFIX} {"k":1}`);
    store.claimFire(job, Date.now());
    const relaunched: string[] = [];
    const outcome = replayCutOffFires({ store, relaunch: (j) => relaunched.push(j.id) });
    expect(outcome).toEqual({ replayed: [], dropped: [job.id] });
    expect(relaunched).toEqual([]);
    expect(store.firesInFlight()).toEqual([]);
  });
});

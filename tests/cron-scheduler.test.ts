/**
 * The cron drain used to await each fire, a whole model turn, before the
 * next: on 2026-09-25 one 38-minute bg-job-done turn in a DM held the
 * mirror's severe-weather check until it was skipped as 34 minutes stale.
 * Sessions now fire independently; one session's fires still run in order.
 */
import { describe, expect, test } from "bun:test";
import { fireIdOf } from "../src/cron/store.ts";
import type { CronJob } from "../src/cron/types.ts";
import { type FireContext, Scheduler } from "../src/scheduler/scheduler.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

function job(id: string, sessionKey: string, nextFireMs = Date.now() - 1000): CronJob {
  return {
    id,
    sessionKey,
    systemEvent: id,
    schedule: { kind: "once", atMs: nextFireMs },
    nextFireMs,
    createdAt: 0,
    lastFiredMs: null,
    status: "active",
    gracePeriodMs: null,
    attachImages: null,
    harnessWritten: true,
  };
}

/**
 * Once-jobs in memory: nextDue is the earliest active one, claimFire ends it
 * and puts the fire on record as in flight, endFire takes it off.
 */
function store(jobs: CronJob[]) {
  const inFlight = new Set<string>();
  return {
    inFlight,
    nextDue: () =>
      jobs.filter((j) => j.status === "active").sort((a, b) => a.nextFireMs - b.nextFireMs)[0] ??
      null,
    claimFire: (j: CronJob, now: number) => {
      const row = jobs.find((x) => x.id === j.id)!;
      inFlight.add(fireIdOf(j));
      row.status = "done";
      row.lastFiredMs = now;
      return row;
    },
    endFire: (fireId: string) => {
      inFlight.delete(fireId);
    },
  };
}

/** An onFire whose fires stay open until released, recording start order. */
function heldFires() {
  const started: string[] = [];
  const release = new Map<string, () => void>();
  const onFire = (j: CronJob) =>
    new Promise<void>((r) => {
      started.push(j.id);
      release.set(j.id, r);
    });
  return { started, onFire, release: (id: string) => release.get(id)?.() };
}

const tick = () => Bun.sleep(5);

describe("cron scheduler", () => {
  test("a long fire in one session does not hold up another session's job", async () => {
    const f = heldFires();
    const s = new Scheduler({
      store: store([
        job("dm-long", "imessage:dm:+15550003001", Date.now() - 2000),
        job("mirror-weather", "mirror:pi-4"),
      ]),
      onFire: f.onFire,
    });
    s.start();
    await tick();
    expect(f.started).toEqual(["dm-long", "mirror-weather"]);
    f.release("dm-long");
    f.release("mirror-weather");
    s.stop();
  });

  test("one session's fires run one after another, in due order", async () => {
    const f = heldFires();
    const key = "imessage:dm:+15550003002";
    const s = new Scheduler({
      store: store([job("second", key, Date.now() - 1000), job("first", key, Date.now() - 2000)]),
      onFire: f.onFire,
    });
    s.start();
    await tick();
    expect(f.started).toEqual(["first"]);
    f.release("first");
    await tick();
    expect(f.started).toEqual(["first", "second"]);
    f.release("second");
    s.stop();
  });

  test("a poke mid-fire never fires a job twice", async () => {
    const f = heldFires();
    const s = new Scheduler({
      store: store([job("a", "s1"), job("b", "s2"), job("c", "s1")]),
      onFire: f.onFire,
    });
    s.start();
    await tick();
    s.poke();
    s.poke();
    await tick();
    f.release("a");
    await tick();
    s.poke();
    await tick();
    expect(f.started.sort()).toEqual(["a", "b", "c"]);
    for (const id of ["b", "c"]) f.release(id);
    s.stop();
  });

  test("a fire that throws is reported and its session's next fire still runs", async () => {
    const errors: unknown[] = [];
    const fired: string[] = [];
    const s = new Scheduler({
      store: store([job("boom", "s1", Date.now() - 2000), job("after", "s1")]),
      onFire: async (j) => {
        fired.push(j.id);
        if (j.id === "boom") throw new Error("model down");
      },
      onError: (e) => errors.push(e),
    });
    s.start();
    await tick();
    expect(fired).toEqual(["boom", "after"]);
    expect(errors).toHaveLength(1);
    s.stop();
  });
});

/**
 * The drain ends only when the store stops handing it a due job, so a job
 * that marking fired does not move is handed back for ever. That is how one
 * hourly job was launched 7.7 million times on 2026-11-01.
 */
describe("a job that is still due after being marked fired", () => {
  test("is launched once in a drain, not until the store gives up", async () => {
    const stuck = job("stuck", "imessage:dm:+15550100001");
    let asked = 0;
    const fired: string[] = [];
    const scheduler = new Scheduler({
      store: {
        // Gives up after 5,000 asks so the unfixed loop ends and the count shows.
        nextDue: () => (++asked > 5_000 ? null : stuck),
        claimFire: () => stuck,
        endFire: () => {},
      },
      onFire: (j) => {
        fired.push(j.id);
      },
    });
    scheduler.start();
    await Bun.sleep(50);
    scheduler.stop();
    expect(fired).toEqual(["stuck"]);
  });
});

/**
 * A job is marked fired before its turn runs, so a daemon that stopped
 * mid-turn never fired it again, and nothing else repeated it either: the
 * wake-up was lost. The store's record of fires in flight is what the next
 * start reads (scheduler/replay.ts), so what is on it when the daemon stops
 * has to be exactly the fires that did not finish.
 */
describe("the record of fires in flight", () => {
  const DM = "imessage:dm:+15550003001";

  test("a fire is on record while it runs and off it once it ends", async () => {
    const f = heldFires();
    const reminder = job("reminder", DM);
    const st = store([reminder]);
    const s = new Scheduler({ store: st, onFire: f.onFire });
    s.start();
    await tick();
    expect([...st.inFlight]).toEqual([fireIdOf(reminder)]);
    f.release("reminder");
    await tick();
    expect(st.inFlight.size).toBe(0);
    s.stop();
  });

  test("a fire that throws is off the record too: it ended", async () => {
    const st = store([job("boom", DM)]);
    const s = new Scheduler({
      store: st,
      onFire: async () => {
        throw new Error("model down");
      },
      onError: () => {},
    });
    s.start();
    await tick();
    expect(st.inFlight.size).toBe(0);
    s.stop();
  });

  test("a fire still running when the daemon stops stays on record, even once the stop has ended it", async () => {
    const f = heldFires();
    const st = store([job("reminder", DM)]);
    const s = new Scheduler({ store: st, onFire: f.onFire });
    s.start();
    await tick();
    s.stop();
    // The stop kills the worker and the turn returns, as a failure.
    f.release("reminder");
    await tick();
    expect(st.inFlight.size).toBe(1);
  });

  test("a fire queued behind another when the daemon stops is not started, and stays on record", async () => {
    const f = heldFires();
    const st = store([job("first", DM, Date.now() - 2000), job("second", DM)]);
    const s = new Scheduler({ store: st, onFire: f.onFire });
    s.start();
    await tick();
    expect(f.started).toEqual(["first"]);
    s.stop();
    f.release("first");
    await tick();
    expect(f.started).toEqual(["first"]);
    expect(st.inFlight.size).toBe(2);
  });

  test("a first launch is not told it was cut off; a fire launched again is told what the record says", async () => {
    const told: Array<[string, Pick<FireContext, "cutOff">]> = [];
    const st = store([job("fresh", DM)]);
    const s = new Scheduler({
      store: st,
      onFire: (j, context) => {
        told.push([j.id, { cutOff: context.cutOff }]);
      },
    });
    s.start();
    await tick();
    s.relaunch(job("begun", "imessage:dm:+15550003002"), { cutOff: true });
    s.relaunch(job("queued", "imessage:dm:+15550003003"), { cutOff: false });
    await tick();
    expect(told).toEqual([
      ["fresh", { cutOff: false }],
      ["begun", { cutOff: true }],
      ["queued", { cutOff: false }],
    ]);
    s.stop();
  });
});

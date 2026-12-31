/**
 * What the fire path itself owes a scheduled turn that a restart may cut off
 * (scheduler/replay.ts launches it again at the next start).
 *
 * It notes on the store's record when the model has the event and when the
 * turn has run to its end, because the next start decides from those two
 * what to do. And a turn the daemon's own stop ended is not a failed job:
 * a killed worker reads as "claude exited without result", which is on the
 * list of failures retried five minutes later, so without the check a stop
 * would launch the same turn twice, once at the next start and once by retry.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopInOrder } from "../src/boot/shutdown.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore, fireIdOf } from "../src/cron/store.ts";
import type { CronJob } from "../src/cron/types.ts";
import type { runModel } from "../src/model/runner.ts";
import { CUT_OFF_NOTE, fireJob, wakeEnvelope } from "../src/scheduler/fire.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";
import { asideShown } from "../src/util/aside.ts";

const root = mkdtempSync(join(tmpdir(), "cron-fire-cutoff-"));
const sandboxWas = process.env.EDMUND_SANDBOX_ROOT;
process.env.EDMUND_SANDBOX_ROOT = join(root, "sandbox");
afterAll(() => {
  if (sandboxWas === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = sandboxWas;
  rmSync(root, { recursive: true, force: true });
});

const KEY = "imessage:dm:+15550105001";
const GUID = "any;-;+15550105001";
let n = 0;
let dataDir: string;
let crons: CronStore;
let state: StateStore;
let alerts: unknown[];

beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  crons = new CronStore(dataDir);
  state = new StateStore(dataDir);
  state.upsertSession({
    sessionKey: KEY,
    claudeSessionId: null,
    chatGuid: GUID,
    isGroup: 0,
    lastInboundMs: Date.now(),
    lastOutboundMs: 0,
  });
  alerts = [];
});

type Run = typeof runModel;
type Ran = Awaited<ReturnType<Run>>;
const ended = (over: Record<string, unknown>) => over as unknown as Ran;

/** Fire one claimed job the way the scheduler does, with a stand-in for the model. */
async function fire(run: Run, opts: { cutOff?: boolean; stopping?: boolean } = {}) {
  const config = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { data_dir: dataDir },
  });
  const job = crons.create({
    sessionKey: KEY,
    systemEvent: "Reminder: the oven is still on",
    schedule: { kind: "once", atMs: Date.now() - 1_000 },
  });
  crons.claimFire(job, Date.now());
  const unused = {} as never;
  await fireJob(
    job,
    {
      config,
      state,
      echoes: unused,
      alert: { notify: async (alert: unknown) => void alerts.push(alert) } as never,
      locks: new SessionLocks(),
      crons,
      ghostPrefs: unused,
      recentThread: () => ({ participants: [], lines: [] }),
      run,
      stopping: () => opts.stopping === true,
    },
    { cutOff: opts.cutOff },
  );
  return { job, record: () => crons.firesInFlight().find((f) => f.fireId === fireIdOf(job)) };
}

const retries = () => crons.listActive(KEY).filter((j) => j.systemEvent.startsWith("[Retry"));

describe("what a fire notes on the record of fires in flight", () => {
  test("that its turn has begun, before the model is handed the event", async () => {
    let seenByTheModel: unknown;
    const { record } = await fire(async () => {
      seenByTheModel = crons.firesInFlight()[0];
      return ended({ ok: false, error: "the model refused" });
    });
    expect(seenByTheModel).toMatchObject({ began: true, ran: false });
    expect(record()).toMatchObject({ began: true, ran: false });
  });

  test("that its turn ran to its end, once it has", async () => {
    const { record } = await fire(async () =>
      ended({ ok: true, reply: "", claudeSessionId: "sess-1" }),
    );
    expect(record()).toMatchObject({ began: true, ran: true });
  });
});

describe("a turn that ends because the daemon is stopping", () => {
  const killed = async () => ended({ ok: false, error: "claude exited without result" });

  test("at any other time is a failed fire: retried in five minutes", async () => {
    await fire(killed);
    expect(retries()).toHaveLength(1);
  });

  test("is not a failed fire: no retry and no alert, and it stays on record for the next start", async () => {
    const { record } = await fire(killed, { stopping: true });
    expect(retries()).toEqual([]);
    expect(alerts).toEqual([]);
    expect(record()).toMatchObject({ began: true, ran: false });
  });

  test("still counts as done when the turn had finished in time", async () => {
    const { record } = await fire(
      async () => ended({ ok: true, reply: "", claudeSessionId: "sess-2" }),
      { stopping: true },
    );
    expect(record()).toMatchObject({ ran: true });
  });
});

describe("a wake-up handled a second time", () => {
  test("says the turn was cut off, straight after the event it is about", async () => {
    const envelopes: string[] = [];
    const run: Run = async (input) => {
      envelopes.push(input.envelope);
      return ended({ ok: true, reply: "", claudeSessionId: "sess-3" });
    };
    await fire(run, { cutOff: true });
    await fire(run);

    expect(envelopes[0]).toContain(`Reminder: the oven is still on\n\n${CUT_OFF_NOTE}`);
    expect(envelopes[1]).toContain("Reminder: the oven is still on");
    expect(envelopes[1]).not.toContain("cut off");
  });

  test("tells the model what it needs to not do it twice", () => {
    expect(CUT_OFF_NOTE).toContain("Do not send or do any of it again");
    expect(CUT_OFF_NOTE).toContain("empty reply");
    const job = { sessionKey: KEY, systemEvent: "Reminder: x" } as CronJob;
    expect(asideShown(wakeEnvelope(job, "[Scheduled event]", null, null))).toBe(
      "[Scheduled event]\n\nReminder: x",
    );
  });
});

describe("how the daemon is wired for it", () => {
  const main = readFileSync(join(import.meta.dir, "..", "src/main.ts"), "utf8");

  test("cut-off fires are launched again before the scheduler can fire anything new", () => {
    const replay = main.indexOf("replayCutOffFires({ store: crons");
    expect(replay).toBeGreaterThan(main.indexOf("const scheduler = new Scheduler({"));
    expect(main.indexOf("scheduler.start();")).toBeGreaterThan(replay);
    // After the sweep of workers a dead daemon left behind: a fire is never
    // launched again while its first turn's worker is still running.
    expect(replay).toBeGreaterThan(main.indexOf("await guardTurnWorkers("));
  });

  test("the scheduler is told the daemon is stopping before anything is torn down", () => {
    const stop = main.indexOf("const shutdown = stopInOrder({");
    const body = main.slice(stop, main.indexOf("process.exit(0)", stop));
    expect(stop).toBeGreaterThan(-1);
    const told = body.indexOf("scheduler.stop();");
    expect(told).toBeGreaterThan(body.indexOf("shuttingDown = true;"));
    for (const teardown of ["watchRuntime.stop()", "stopBridge()", "shutdownWorkerPool()"]) {
      expect(body.indexOf(teardown)).toBeGreaterThan(told);
    }
    expect(main).toContain("stopping: () => shuttingDown");
    // What the scheduler knows of this fire, cut off or not, goes with it.
    const fired = main.slice(main.indexOf("onFire: (job, context) =>"));
    expect(fired.slice(0, fired.indexOf("onError:"))).toMatch(/\n\s+context,\n\s+\),\n/);
  });
});

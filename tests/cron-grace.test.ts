/**
 * `grace_minutes: 0` is documented as "always fire no matter how late". It
 * was stored as 0 ms of grace, and a job is skipped when it is any later than
 * its grace, so such a job was skipped whenever it was late at all (seen on
 * 2026-08-10: "skip stale job (0m late, grace=0m)"). One active reminder
 * carried it on 2026-12-05.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../src/config/config.ts";
import { CronStore } from "../src/cron/store.ts";
import { graceFromMinutes } from "../src/mcp/tools/cron.ts";
import type { runModel } from "../src/model/runner.ts";
import { fireJob } from "../src/scheduler/fire.ts";
import { EchoCache } from "../src/sessions/echo-cache.ts";
import { SessionLocks } from "../src/sessions/locks.ts";
import { StateStore } from "../src/sessions/store.ts";

const root = mkdtempSync(join(tmpdir(), "cron-grace-"));
const sandboxWas = process.env.EDMUND_SANDBOX_ROOT;
process.env.EDMUND_SANDBOX_ROOT = join(root, "sandbox");
afterAll(() => {
  if (sandboxWas === undefined) Reflect.deleteProperty(process.env, "EDMUND_SANDBOX_ROOT");
  else process.env.EDMUND_SANDBOX_ROOT = sandboxWas;
  rmSync(root, { recursive: true, force: true });
});

const KEY = "imessage:dm:+15550108001";
let n = 0;
let dataDir: string;
let crons: CronStore;
let state: StateStore;

beforeEach(() => {
  dataDir = join(root, `data-${++n}`);
  crons = new CronStore(dataDir);
  state = new StateStore(dataDir);
  state.upsertSession({
    sessionKey: KEY,
    claudeSessionId: null,
    chatGuid: "any;-;+15550108001",
    isGroup: 0,
    lastInboundMs: 0,
    lastOutboundMs: 0,
  });
});

/** Fire a reminder that is `lateMs` overdue; true when the model was run. */
async function firesWhenLate(gracePeriodMs: number | null, lateMs: number): Promise<boolean> {
  // The store moves a past time up to "now" on create, so the lateness is
  // set on the job the way a daemon that was down finds it.
  const created = crons.create({
    sessionKey: KEY,
    systemEvent: "Reminder: renew the passport",
    schedule: { kind: "once", atMs: Date.now() + 60_000 },
    gracePeriodMs,
  });
  const job = { ...created, nextFireMs: Date.now() - lateMs };
  crons.claimFire(job, Date.now());
  let ran = false;
  const run = (async () => {
    ran = true;
    return { ok: true, reply: "", claudeSessionId: "s" };
  }) as unknown as typeof runModel;
  const config = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: {},
    identity: {},
    paths: { data_dir: dataDir },
  });
  const unused = {} as never;
  await fireJob(job, {
    config,
    state,
    echoes: new EchoCache(),
    alert: { notify: async () => {} } as never,
    locks: new SessionLocks(),
    crons,
    ghostPrefs: unused,
    recentThread: () => ({ participants: [], lines: [] }),
    run,
  });
  return ran;
}

describe("grace_minutes: 0", () => {
  test("is stored as no grace at all", () => {
    expect(graceFromMinutes(0)).toBeNull();
    expect(graceFromMinutes(45)).toBe(45 * 60_000);
    expect(graceFromMinutes(undefined)).toBeUndefined();
  });

  test("a row stored before the fix, with 0 ms, still fires an hour late", async () => {
    expect(await firesWhenLate(0, 3_600_000)).toBe(true);
  });

  test("a real grace still skips a job later than it", async () => {
    expect(await firesWhenLate(30 * 60_000, 3_600_000)).toBe(false);
  });
});

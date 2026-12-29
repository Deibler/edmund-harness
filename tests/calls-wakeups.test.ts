/**
 * Results reach a conversation on a call at once. Texting debounces a finished
 * tool job 20 s so a burst becomes one reply; on the first live call that,
 * plus the turn in flight, left the caller waiting 27 s.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_JOB_HEAD, isResultEvent, queueCompletionWakeUp } from "../src/agents/messages.ts";
import { CronStore } from "../src/cron/store.ts";

const DM = "imessage:dm:+15550100001";
const OTHER = "imessage:dm:+15550100002";

let dir: string;
let crons: CronStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edmund-wakeups-"));
  crons = new CronStore(dir);
});
afterEach(() => {
  crons.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("expedite", () => {
  test("a debounced completion fires now, and is moved once", () => {
    queueCompletionWakeUp(crons, DM, `${TOOL_JOB_HEAD} finished (status: done).`);
    const [queued] = crons.listActive(DM);
    expect(queued!.nextFireMs).toBeGreaterThan(Date.now() + 15_000);

    expect(crons.expedite(DM, isResultEvent)).toBe(1);
    const [due] = crons.listActive(DM);
    expect(due!.nextFireMs).toBeLessThanOrEqual(Date.now());
    // The next poll finds nothing left in the future.
    expect(crons.expedite(DM, isResultEvent)).toBe(0);
  });

  test("leaves other wake-ups and other conversations alone", () => {
    const reminder = crons.create({
      sessionKey: DM,
      systemEvent: "Reminder: stand up",
      schedule: { kind: "once", atMs: Date.now() + 60_000 },
    });
    queueCompletionWakeUp(crons, OTHER, `${TOOL_JOB_HEAD} finished (status: done).`);
    expect(crons.expedite(DM, isResultEvent)).toBe(0);
    expect(crons.get(reminder.id)!.nextFireMs).toBeGreaterThan(Date.now() + 50_000);
    expect(crons.listActive(OTHER)[0]!.nextFireMs).toBeGreaterThan(Date.now() + 15_000);
  });
});

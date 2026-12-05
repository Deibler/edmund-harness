/**
 * The daily cost line (`src/spend/day-line.ts`): read from the spend ledger,
 * a rewrite told apart from a read, inside the hour from after it, and each
 * finished day told once across restarts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costDay, costDayFields, tellFinishedDays } from "../src/spend/day-line.ts";
import { getSpendLedger, recordCompaction } from "../src/spend/ledger.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function ledgerDir(): string {
  const d = mkdtempSync(join(tmpdir(), "cost-day-"));
  dirs.push(d);
  return d;
}

const MIN = 60_000;
const DAY = "2026-12-04";
const NOON = new Date(2026, 11, 4, 12, 0).getTime();
const A = "imessage:dm:+15550100061";
const B = "imessage:dm:+15550100062";

function run(
  dataDir: string,
  at: number,
  session: string,
  ctx: number,
  write: number | null,
  cost: number | null,
) {
  getSpendLedger(dataDir).record(
    {
      sessionKey: session,
      subsystem: "turn",
      costUsd: cost,
      contextTokens: ctx,
      cacheWriteTokens: write,
    },
    at,
  );
}

describe("a day's cost", () => {
  test("rewrites are told apart from reads, and inside the hour from after it", () => {
    const dir = ledgerDir();
    // The evening before: A's last run, two hours before midnight.
    run(dir, new Date(2026, 11, 3, 22, 0).getTime(), A, 150_000, 2_000, 0.4);
    // A comes back after the night: a rewrite after the hour.
    run(dir, NOON, A, 150_000, 150_000, 2.0);
    // Ten minutes later, a read: most of the context came from the cache.
    run(dir, NOON + 10 * MIN, A, 152_000, 3_000, 0.5);
    // Twenty minutes later, something changed the prefix: a rewrite in the hour.
    run(dir, NOON + 30 * MIN, A, 153_000, 140_000, 1.9);
    // B: its first run ever is a rewrite with no run before it.
    run(dir, NOON + 5 * MIN, B, 90_000, 90_000, 1.1);
    // A tiny context is never a rewrite worth telling.
    run(dir, NOON + 6 * MIN, B, 8_000, 8_000, 0.05);
    // An older row with no cache figure counts in turns and spend only.
    run(dir, NOON + 7 * MIN, B, 95_000, null, 0.3);
    // A one-shot call with no context: spend, not a turn.
    getSpendLedger(dir).record({ sessionKey: A, subsystem: "maintainer", costUsd: 0.2 }, NOON);
    // A cost nobody could know.
    run(dir, NOON + 8 * MIN, B, 95_000, 1_000, null);
    // C ran just before midnight, and rewrote twenty minutes later: in the hour.
    const C = "imessage:dm:+15550100063";
    run(dir, new Date(2026, 11, 3, 23, 50).getTime(), C, 100_000, 1_000, 0.3);
    run(dir, new Date(2026, 11, 4, 0, 10).getTime(), C, 100_000, 100_000, 1.5);
    // The next day is not this day.
    run(dir, new Date(2026, 11, 5, 0, 30).getTime(), A, 150_000, 150_000, 9.0);

    recordCompaction(dir, A, "applied", NOON + 40 * MIN);
    recordCompaction(dir, A, "aborted", NOON + 50 * MIN);
    recordCompaction(dir, B, "auto", NOON + 55 * MIN);

    const d = costDay(getSpendLedger(dir).database, DAY);
    expect(d.turns).toBe(8);
    expect(d.rewritesInHour.n).toBe(2);
    expect(d.rewritesInHour.usd).toBeCloseTo(3.4, 6);
    expect(d.rewritesAfter.n).toBe(2);
    expect(d.rewritesAfter.usd).toBeCloseTo(3.1, 6);
    expect(d.spendUsd).toBeCloseTo(2.0 + 0.5 + 1.9 + 1.1 + 0.05 + 0.3 + 0.2 + 1.5, 6);
    expect(d.conversationUsd).toBeCloseTo(2.0 + 0.5 + 1.9 + 1.1 + 0.05 + 0.3 + 1.5, 6);
    expect(d.compactions).toEqual({ applied: 1, aborted: 1, failed: 0, auto: 1 });
    expect(d.unknownCost).toBe(1);
    expect(costDayFields(d)).toMatchObject({
      day: DAY,
      rewrites_in_hour: "2 ($3.40)",
      rewrites_after: "2 ($3.10)",
    });
  });
});

describe("each finished day is told once", () => {
  test("told the morning after, not again, and the next day in turn", () => {
    const dir = ledgerDir();
    const statePath = join(dir, "state", "cost-line.json");
    run(dir, NOON, A, 150_000, 150_000, 2.0);
    const told: Array<Record<string, string | number>> = [];
    const tell = (f: Record<string, string | number>) => told.push(f);

    const morning = new Date(2026, 11, 5, 8, 0).getTime();
    expect(tellFinishedDays({ dataDir: dir, statePath, now: morning, tell })).toBe(DAY);
    // A restart an hour later reads the file and says nothing.
    expect(tellFinishedDays({ dataDir: dir, statePath, now: morning + 60 * MIN, tell })).toBeNull();
    expect(told.map((f) => f.day)).toEqual([DAY]);
    expect(told[0]).toMatchObject({ turns: 1, spend: "$2.00" });

    const nextMorning = new Date(2026, 11, 6, 0, 30).getTime();
    expect(tellFinishedDays({ dataDir: dir, statePath, now: nextMorning, tell })).toBe(
      "2026-12-05",
    );
    expect(told.map((f) => f.day)).toEqual([DAY, "2026-12-05"]);
  });
});

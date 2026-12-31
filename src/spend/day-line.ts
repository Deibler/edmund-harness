/**
 * One line a day saying what the day cost and where the avoidable part went:
 *
 *   [cost] day=2026-12-05 turns=412 spend=$231.40 conversation=$198.12
 *          rewrites_in_hour=9 ($21.30) rewrites_after=58 ($88.02)
 *          compactions=11 aborted=2 failed=0 auto=1 unknown_cost=3
 *
 * A rewrite is a conversation run that wrote about its whole context to the
 * prompt cache (`cache_write_tokens` at least half of `ctx_tokens`, on a
 * context of 20k tokens or more): it paid for the prefix again instead of
 * reading it. One that came within the hour of the same conversation's last
 * run is the avoidable kind (the cache was alive and something changed the
 * prefix: a new tool list, a changed person file, a restart); one after
 * the hour is what an expired cache costs. Their costs are the runs' whole
 * costs, not the rewrite's share of them.
 *
 * Read from the spend ledger, the system of record, so a restart neither
 * loses a day nor tells one twice (`data/state/cost-line.json` remembers the
 * last day told). Runs recorded before the ledger kept cache writes are
 * counted in turns and spend and in neither rewrite count.
 */
import type { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { every } from "../util/every.ts";
import { log } from "../util/log.ts";
import { getSpendLedger, localDay } from "./ledger.ts";

const HOUR_MS = 60 * 60_000;
/** Below this, a run's whole context is too small for its rewrite to matter. */
const REWRITE_MIN_CONTEXT = 20_000;

export type CostDay = {
  day: string;
  /** Conversation runs: those that recorded cache writes or a context. */
  turns: number;
  /** Everything the ledger booked that day, every subsystem. */
  spendUsd: number;
  conversationUsd: number;
  rewritesInHour: { n: number; usd: number };
  rewritesAfter: { n: number; usd: number };
  compactions: { applied: number; aborted: number; failed: number; auto: number };
  /** Runs whose cost could not be known (a running total that went down). */
  unknownCost: number;
  /** Runs on a plan (Codex): no dollars, so their tokens and the plan's
   *  meter as it stood at the day's last reading. */
  plan: { runs: number; inputTokens: number; cachedTokens: number; outputTokens: number };
  allowancePercent: number | null;
};

/** Local midnight that starts `day` (YYYY-MM-DD), in the daemon's zone. */
function dayStartMs(day: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d).getTime();
}

export function costDay(db: Database, day: string): CostDay {
  const from = dayStartMs(day);
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const to = new Date(y, m - 1, d + 1).getTime();

  const all = db
    .query(
      `SELECT COALESCE(SUM(cost_usd), 0) AS usd,
              SUM(CASE WHEN cost_usd IS NULL AND in_tokens IS NULL THEN 1 ELSE 0 END) AS unknown,
              SUM(CASE WHEN in_tokens IS NOT NULL THEN 1 ELSE 0 END) AS plan_runs,
              COALESCE(SUM(in_tokens), 0) AS plan_in,
              COALESCE(SUM(cached_tokens), 0) AS plan_cached,
              COALESCE(SUM(out_tokens), 0) AS plan_out
         FROM turns WHERE ts >= ? AND ts < ?`,
    )
    .get(from, to) as {
    usd: number;
    unknown: number | null;
    plan_runs: number | null;
    plan_in: number;
    plan_cached: number;
    plan_out: number;
  };
  const meter = db
    .query(
      `SELECT allowance_pct AS pct FROM turns
        WHERE ts >= ? AND ts < ? AND allowance_pct IS NOT NULL ORDER BY id DESC LIMIT 1`,
    )
    .get(from, to) as { pct: number } | null;

  // Each conversation run with the gap since that conversation's previous
  // one. The window starts an hour early so a day's first run has its gap.
  const runs = db
    .query(
      `SELECT ts, cost_usd AS usd, ctx_tokens AS ctx, cache_write_tokens AS w, gap FROM (
         SELECT ts, cost_usd, ctx_tokens, cache_write_tokens,
                ts - LAG(ts) OVER (PARTITION BY session_key ORDER BY ts, id) AS gap
           FROM turns
          WHERE ts >= ? AND ts < ? AND ctx_tokens IS NOT NULL
       ) WHERE ts >= ?`,
    )
    .all(from - HOUR_MS, to, from) as Array<{
    ts: number;
    usd: number | null;
    ctx: number;
    w: number | null;
    gap: number | null;
  }>;

  const out: CostDay = {
    day,
    turns: runs.length,
    spendUsd: all.usd,
    conversationUsd: 0,
    rewritesInHour: { n: 0, usd: 0 },
    rewritesAfter: { n: 0, usd: 0 },
    compactions: { applied: 0, aborted: 0, failed: 0, auto: 0 },
    unknownCost: all.unknown ?? 0,
    plan: {
      runs: all.plan_runs ?? 0,
      inputTokens: all.plan_in,
      cachedTokens: all.plan_cached,
      outputTokens: all.plan_out,
    },
    allowancePercent: meter?.pct ?? null,
  };
  for (const r of runs) {
    out.conversationUsd += r.usd ?? 0;
    if (r.w === null || r.ctx < REWRITE_MIN_CONTEXT || r.w < r.ctx / 2) continue;
    const bucket = r.gap !== null && r.gap < HOUR_MS ? out.rewritesInHour : out.rewritesAfter;
    bucket.n += 1;
    bucket.usd += r.usd ?? 0;
  }

  const compactions = db
    .query(
      "SELECT outcome, COUNT(*) AS n FROM compactions WHERE ts >= ? AND ts < ? GROUP BY outcome",
    )
    .all(from, to) as Array<{ outcome: string; n: number }>;
  for (const c of compactions) {
    if (c.outcome in out.compactions)
      out.compactions[c.outcome as keyof CostDay["compactions"]] = c.n;
  }
  return out;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

export function costDayFields(d: CostDay): Record<string, string | number> {
  return {
    day: d.day,
    turns: d.turns,
    spend: usd(d.spendUsd),
    conversation: usd(d.conversationUsd),
    rewrites_in_hour: `${d.rewritesInHour.n} (${usd(d.rewritesInHour.usd)})`,
    rewrites_after: `${d.rewritesAfter.n} (${usd(d.rewritesAfter.usd)})`,
    compactions: d.compactions.applied,
    aborted: d.compactions.aborted,
    failed: d.compactions.failed,
    auto: d.compactions.auto,
    unknown_cost: d.unknownCost,
    // Only on a day something ran on a plan, so a Claude-only day's line is
    // what it was.
    ...(d.plan.runs > 0
      ? {
          plan_runs: d.plan.runs,
          plan_in: d.plan.inputTokens,
          plan_cached: d.plan.cachedTokens,
          plan_out: d.plan.outputTokens,
          ...(d.allowancePercent !== null ? { plan_allowance: `${d.allowancePercent}%` } : {}),
        }
      : {}),
  };
}

/**
 * Tell each finished day once. Called at start and then hourly; the first
 * call after a gap tells only yesterday, so a daemon that was down a week
 * does not fill the log with a week of lines at once.
 */
export function tellFinishedDays(opts: {
  dataDir: string;
  statePath: string;
  now?: number;
  tell?: (fields: Record<string, string | number>) => void;
}): string | null {
  const now = opts.now ?? Date.now();
  const yesterday = localDay(dayStartMs(localDay(now)) - 1);
  let last: string | null = null;
  try {
    last =
      (JSON.parse(readFileSync(opts.statePath, "utf8")) as { lastDay?: string }).lastDay ?? null;
  } catch {
    // First run: tell yesterday.
  }
  if (last !== null && last >= yesterday) return null;
  const fields = costDayFields(costDay(getSpendLedger(opts.dataDir).database, yesterday));
  (opts.tell ?? ((f) => log.info("cost", "day", f)))(fields);
  mkdirSync(dirname(opts.statePath), { recursive: true });
  writeFileSync(`${opts.statePath}.tmp`, JSON.stringify({ lastDay: yesterday }));
  renameSync(`${opts.statePath}.tmp`, opts.statePath);
  return yesterday;
}

export function startDailyCostLine(opts: { dataDir: string; statePath: string }): () => void {
  const tick = () => {
    try {
      tellFinishedDays(opts);
    } catch (err) {
      log.warn("cost", "could not tell the day's cost", { error: (err as Error).message });
    }
  };
  tick();
  const t = every(HOUR_MS, "daily cost line", tick);
  (t as { unref?: () => void }).unref?.();
  return () => clearInterval(t);
}

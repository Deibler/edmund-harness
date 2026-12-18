import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PlanTokens } from "../spend/ledger.ts";

/**
 * Reading Codex's own session rollout for the one number its exec stream
 * does not expose: the thread's live context.
 *
 * `turn.completed` usage is cumulative over the thread's whole life — a
 * long-lived thread reported `in=9M` while its actual per-request context
 * was 200k (read from this file, 2026-08-11). Every request Codex makes is
 * recorded in the rollout as a `token_count` event whose
 * `last_token_usage.input_tokens` IS the live context, so the harness reads
 * the last one instead of guessing from cumulative totals. The auto-compact
 * threshold is the only consumer, and it needs "context", not "spend".
 *
 * The rollout lives under CODEX_HOME (default ~/.codex) regardless of
 * `--ignore-user-config`, at sessions/YYYY/MM/DD/rollout-<ts>-<thread>.jsonl,
 * dated by the thread's creation day.
 */

/** How much of the file tail to scan for the last token_count. Requests are
 *  logged frequently, so the final one is never far from the end; the margin
 *  covers a long final assistant message written after it. */
const TAIL_BYTES = 256 * 1024;

/** How many day-directories to walk, newest first, before giving up. A
 *  thread older than this has long since been re-anchored or evicted. */
const MAX_DAY_DIRS = 90;

function codexSessionsDir(): string {
  const home = process.env.CODEX_HOME?.trim();
  return join(home?.length ? home : join(homedir(), ".codex"), "sessions");
}

function sortedDesc(entries: string[]): string[] {
  return entries.filter((name) => /^\d+$/.test(name)).sort((a, b) => Number(b) - Number(a));
}

/** The rollout file for a thread id, searching newest day-directories first. */
export function rolloutPathForThread(
  threadId: string,
  root: string = codexSessionsDir(),
): string | null {
  if (!threadId) return null;
  const suffix = `-${threadId}.jsonl`;
  let scanned = 0;
  let years: string[];
  try {
    years = sortedDesc(readdirSync(root));
  } catch {
    return null;
  }
  for (const year of years) {
    for (const month of sortedDesc(safeReaddir(join(root, year)))) {
      for (const day of sortedDesc(safeReaddir(join(root, year, month)))) {
        if (scanned++ >= MAX_DAY_DIRS) return null;
        const dir = join(root, year, month, day);
        for (const file of safeReaddir(dir)) {
          if (file.endsWith(suffix)) return join(dir, file);
        }
      }
    }
  }
  return null;
}

function safeReaddir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

type TokenCount = {
  info?: {
    last_token_usage?: { input_tokens?: number };
    total_token_usage?: {
      input_tokens?: number;
      cached_input_tokens?: number;
      output_tokens?: number;
    };
  };
  rate_limits?: {
    plan_type?: string;
    primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
  };
};

/** The last `token_count` event in the file's tail that `take` accepts. */
function lastTokenCount<T>(path: string, take: (row: TokenCount) => T | null): T | null {
  let tail: string;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(size - start);
      readSync(fd, buffer, 0, buffer.length, start);
      tail = buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }

  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    // The first line of the tail may be a truncated JSON row; parse failures
    // just skip it.
    if (!line.startsWith("{")) continue;
    try {
      const row = JSON.parse(line) as { payload?: TokenCount & { type?: string } };
      if (row.payload?.type !== "token_count") continue;
      const taken = take(row.payload);
      if (taken !== null) return taken;
    } catch {
      // Truncated or foreign line — keep walking up.
    }
  }
  return null;
}

/** Last `token_count` event's live-context reading, from the file's tail. */
export function liveContextFromRollout(path: string): number | null {
  return lastTokenCount(path, (row) => {
    const live = row.info?.last_token_usage?.input_tokens;
    return typeof live === "number" && live >= 0 ? live : null;
  });
}

export type CodexAllowance = {
  /** How much of the account's allowance window is spent, 0 to 100. */
  usedPercent: number;
  /** Length of that window in minutes (10080 is a week), when the CLI says. */
  windowMinutes: number | null;
  /** When the window starts over, when the CLI says. */
  resetsAtMs: number | null;
};

/**
 * How much of the account's allowance is spent, as the provider last told
 * the CLI. Each request's `token_count` row carries it, so this is the one
 * place a harness on a subscription can see the limit coming: the stream says
 * nothing until the turn that fails with "You've hit your usage limit".
 */
export function allowanceFromRollout(path: string): CodexAllowance | null {
  return lastTokenCount(path, (row) => {
    const primary = row.rate_limits?.primary;
    if (typeof primary?.used_percent !== "number") return null;
    return {
      usedPercent: primary.used_percent,
      windowMinutes: typeof primary.window_minutes === "number" ? primary.window_minutes : null,
      resetsAtMs: typeof primary.resets_at === "number" ? primary.resets_at * 1000 : null,
    };
  });
}

/**
 * The thread's running token totals as of its last request. A turn's own
 * tokens are the rise in these across it (planTokensSince, src/spend/ledger.ts).
 */
export function threadTotalsFromRollout(path: string): PlanTokens | null {
  return lastTokenCount(path, (row) => {
    const total = row.info?.total_token_usage;
    if (typeof total?.input_tokens !== "number" || typeof total.output_tokens !== "number") {
      return null;
    }
    return {
      input: total.input_tokens,
      cachedInput: total.cached_input_tokens ?? 0,
      output: total.output_tokens,
    };
  });
}

export function threadTotalsForThread(threadId: string, root?: string): PlanTokens | null {
  const path = rolloutPathForThread(threadId, root);
  return path ? threadTotalsFromRollout(path) : null;
}

/** The thread's live context in tokens, or null when the rollout is missing
 *  or unreadable (ephemeral run, format drift, foreign CODEX_HOME). */
export function liveContextForThread(threadId: string, root?: string): number | null {
  const path = rolloutPathForThread(threadId, root);
  return path ? liveContextFromRollout(path) : null;
}

/** The account's allowance as of this thread's last request, or null. */
export function allowanceForThread(threadId: string, root?: string): CodexAllowance | null {
  const path = rolloutPathForThread(threadId, root);
  return path ? allowanceFromRollout(path) : null;
}

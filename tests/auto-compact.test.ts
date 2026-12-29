/**
 * Tests for the auto-compact decision + the markCompacted persistence
 * path. The /compact injection itself (warm worker stdin → Claude Code)
 * is exercised via the worker/pool integration paths, not here.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPACT_QUIET_MS,
  QuietCompactions,
  cliCompactWindow,
  compactNowOrQuiet,
  contextTokens,
  shouldCompact,
} from "../src/claude/auto-compact.ts";
import { loadConfig } from "../src/config/config.ts";
import { toolEnv } from "../src/model/mcp-config.ts";
import { StateStore } from "../src/sessions/store.ts";

const CFG_ON = {
  enabled: true,
  threshold_tokens: 400_000,
};

describe("shouldCompact", () => {
  test("false when disabled", () => {
    expect(
      shouldCompact({ cache_read_input_tokens: 1_000_000 }, { ...CFG_ON, enabled: false }),
    ).toBe(false);
  });

  test("false when usage missing", () => {
    expect(shouldCompact(undefined, CFG_ON)).toBe(false);
  });

  test("trips on cache_read crossing threshold", () => {
    expect(shouldCompact({ cache_read_input_tokens: 400_001 }, CFG_ON)).toBe(true);
  });

  test("trips on cache_create + input crossing threshold (cold path)", () => {
    expect(
      shouldCompact({ cache_creation_input_tokens: 350_000, input_tokens: 100_000 }, CFG_ON),
    ).toBe(true);
  });

  test("false on small prefix", () => {
    expect(
      shouldCompact(
        { cache_read_input_tokens: 50_000, cache_creation_input_tokens: 1_000 },
        CFG_ON,
      ),
    ).toBe(false);
  });

  test("threshold is configurable", () => {
    expect(
      shouldCompact(
        { cache_read_input_tokens: 100_001 },
        {
          ...CFG_ON,
          threshold_tokens: 100_000,
        },
      ),
    ).toBe(true);
  });

  test("multi-tool turn: cumulative reads past threshold do NOT trip when per-call context is small", () => {
    // The 2026-07-28 regression: 10 round-trips summed to ~1.03M reads
    // over a ~107k actual context, tripping an 800k threshold at ~13%.
    const iterations = Array.from({ length: 10 }, () => ({
      cache_read_input_tokens: 100_000,
      cache_creation_input_tokens: 3_000,
      input_tokens: 500,
    }));
    const usage = {
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 30_000,
      input_tokens: 5_000,
      iterations,
    };
    expect(shouldCompact(usage, { enabled: true, threshold_tokens: 800_000 })).toBe(false);
    expect(contextTokens(usage)).toBe(103_500);
  });

  test("multi-tool turn trips when a single call genuinely exceeds the threshold", () => {
    const usage = {
      cache_read_input_tokens: 2_000_000,
      iterations: [
        {
          cache_read_input_tokens: 780_000,
          cache_creation_input_tokens: 15_000,
          input_tokens: 200,
        },
        { cache_read_input_tokens: 795_000, cache_creation_input_tokens: 6_000, input_tokens: 100 },
      ],
    };
    expect(shouldCompact(usage, { enabled: true, threshold_tokens: 800_000 })).toBe(true);
    expect(contextTokens(usage)).toBe(801_100);
  });

  test("empty iterations array falls back to turn totals", () => {
    expect(contextTokens({ cache_read_input_tokens: 450_000, iterations: [] })).toBe(450_000);
  });

  test("measured per-call context wins over summed totals (old CLI without iterations)", () => {
    // Worker measured the real largest call at 107k; the result event's
    // totals sum 10 round-trips to 1M. Measured must win — falling back
    // to (or maxing with) the summed totals reintroduces the false trip.
    const usage = { cache_read_input_tokens: 1_000_000 };
    expect(shouldCompact(usage, { enabled: true, threshold_tokens: 800_000 }, 107_000)).toBe(false);
    expect(shouldCompact(usage, { enabled: true, threshold_tokens: 800_000 }, 810_000)).toBe(true);
  });

  test("measured context can trip even when the result carried no usage", () => {
    expect(shouldCompact(undefined, CFG_ON, 400_001)).toBe(true);
    expect(shouldCompact(undefined, CFG_ON, 0)).toBe(false);
  });
});

describe("StateStore markCompacted", () => {
  function tempStore() {
    const dir = mkdtempSync(join(tmpdir(), "compact-"));
    const state = new StateStore(dir);
    return {
      state,
      cleanup: () => {
        state.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test("starts at 0; markCompacted bumps the boundary", () => {
    const { state, cleanup } = tempStore();
    try {
      expect(state.getLastCompactAtMs("imessage:dm:+1")).toBe(0);
      const before = Date.now();
      state.markCompacted("imessage:dm:+1");
      const stamped = state.getLastCompactAtMs("imessage:dm:+1");
      expect(stamped).toBeGreaterThanOrEqual(before);
    } finally {
      cleanup();
    }
  });

  test("markCompacted is idempotent (latest wins)", () => {
    const { state, cleanup } = tempStore();
    try {
      state.markCompacted("imessage:dm:+1");
      const first = state.getLastCompactAtMs("imessage:dm:+1");
      // small delay so timestamps differ
      const target = Date.now() + 5;
      while (Date.now() < target) {
        /* spin */
      }
      state.markCompacted("imessage:dm:+1");
      const second = state.getLastCompactAtMs("imessage:dm:+1");
      expect(second).toBeGreaterThanOrEqual(first);
    } finally {
      cleanup();
    }
  });
});

describe("a tripped compaction waits for a quiet moment", () => {
  function clock() {
    let now = 0;
    let seq = 0;
    const due = new Map<number, { at: number; fn: () => void }>();
    return {
      timers: {
        set: (fn: () => void, ms: number) => {
          seq += 1;
          due.set(seq, { at: now + ms, fn });
          return seq as unknown as ReturnType<typeof setTimeout>;
        },
        clear: (t: ReturnType<typeof setTimeout>) => {
          due.delete(t as unknown as number);
        },
      },
      advance(ms: number) {
        now += ms;
        for (const [id, d] of [...due]) {
          if (d.at <= now) {
            due.delete(id);
            d.fn();
          }
        }
      },
    };
  }
  const KEY = "imessage:dm:+15550100071";

  test("starts after 90 s with no new turn, and not before", () => {
    const c = clock();
    const q = new QuietCompactions(c.timers);
    let started = 0;
    q.wait(KEY, () => started++);
    c.advance(COMPACT_QUIET_MS - 1);
    expect(started).toBe(0);
    c.advance(1);
    expect(started).toBe(1);
    expect(q.waiting(KEY)).toBe(false);
  });

  test("a turn in the conversation cancels it, and the next trip waits afresh", () => {
    const c = clock();
    const q = new QuietCompactions(c.timers);
    let started = 0;
    q.wait(KEY, () => started++);
    c.advance(60_000);
    expect(q.cancel(KEY)).toBe(true);
    c.advance(60_000);
    expect(started).toBe(0);
    q.wait(KEY, () => started++);
    c.advance(60_000);
    expect(started).toBe(0);
    c.advance(30_000);
    expect(started).toBe(1);
    expect(q.cancel(KEY)).toBe(false);
  });

  test("a second trip replaces the first wait: one compaction, timed from the last", () => {
    const c = clock();
    const q = new QuietCompactions(c.timers);
    let started = 0;
    q.wait(KEY, () => started++);
    c.advance(60_000);
    q.wait(KEY, () => started++);
    c.advance(60_000);
    expect(started).toBe(0);
    c.advance(30_000);
    expect(started).toBe(1);
    c.advance(COMPACT_QUIET_MS * 2);
    expect(started).toBe(1);
  });

  test("one conversation's turn does not cancel another's wait", () => {
    const c = clock();
    const q = new QuietCompactions(c.timers);
    let started = 0;
    q.wait(KEY, () => started++);
    q.cancel("imessage:dm:+15550100072");
    c.advance(COMPACT_QUIET_MS);
    expect(started).toBe(1);
  });

  test("a quarter over the threshold, it does not wait", () => {
    expect(compactNowOrQuiet(200_000, 200_000)).toBe("quiet");
    expect(compactNowOrQuiet(249_999, 200_000)).toBe("quiet");
    expect(compactNowOrQuiet(250_000, 200_000)).toBe("now");
  });

  test("the CLI's own compaction comes after the harness has stopped waiting, whatever the threshold", () => {
    // The CLI compacts 33,000 under the window it is given (measured).
    const cliAt = (threshold?: number) => cliCompactWindow(threshold) - 33_000;
    expect(cliAt(200_000)).toBe(300_000);
    for (const threshold of [80_000, 120_000, 150_000, 200_000]) {
      expect(compactNowOrQuiet(cliAt(threshold), threshold)).toBe("now");
      expect(compactNowOrQuiet(cliAt(threshold) - 20_000, threshold)).toBe("now");
    }
    // Bounded where the harness's threshold is high or not set, and never
    // under what the CLI accepts.
    expect(cliAt(800_000)).toBe(300_000);
    expect(cliAt()).toBe(300_000);
    expect(cliCompactWindow(10_000)).toBe(100_000);
  });

  test("a worker is started with the window worked out from its threshold", () => {
    const config = loadConfig(join(import.meta.dir, "..", "config.example.toml"));
    config.claude.auto_compact.threshold_tokens = 160_000;
    const env = toolEnv(config, "imessage:dm:+15550100051", "/tmp/sandbox");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(String(160_000 * 1.5 + 33_000));
  });

  test("the turn cancels a wait when it begins and waits only below the forcing size", () => {
    const read = (f: string) =>
      readFileSync(join(import.meta.dir, "..", "src", "channels", f), "utf8");
    const turn = read("turn.ts");
    const began = turn.indexOf("turnBegan(key);");
    expect(began).toBeGreaterThan(turn.indexOf("export async function handleBatch("));
    expect(began).toBeLessThan(turn.indexOf("beginTurn(key, turnId);"));
    const compaction = read("compaction.ts");
    expect(compaction).toMatch(
      /export function turnBegan\([^)]*\): void \{\s*if \(quiet\.cancel\(key\)\)/,
    );
    expect(compaction).toContain(
      'if (compactNowOrQuiet(wanted.context, wanted.trigger) === "now") compactSoon(key, deps);',
    );
    expect(compaction).toContain(
      "else quiet.wait(key, () => compactSoon(key, deps), COMPACT_QUIET_MS);",
    );
  });
});

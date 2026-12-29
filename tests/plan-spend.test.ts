/**
 * What a run on a plan cost: its own tokens, and the plan's meter.
 *
 * A Codex run on a ChatGPT plan has no price. Until 2026-12-18 such a run was
 * booked with no cost at all, so the ledger and the daily line said nothing
 * of it and nothing warned before the turn that fails with "You've hit your
 * usage limit". Measured that day on CLI 0.179: the usage a turn reports is
 * its thread's whole life (30,126 input after one turn, 60,285 after the
 * second), so a turn's own tokens are the rise.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  markPassed,
  planAllowanceStatePath,
  watchPlanAllowance,
} from "../src/alerts/plan-allowance.ts";
import { threadTotalsFromRollout } from "../src/codex/rollout.ts";
import { codexThreadTotals } from "../src/codex/runner.ts";
import { costDay, costDayFields } from "../src/spend/day-line.ts";
import {
  NO_PLAN_TOKENS,
  SpendLedger,
  planTokensSince,
  resumedRunSpend,
} from "../src/spend/ledger.ts";

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "plan-spend-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a turn's own tokens", () => {
  test("are the rise in the thread's totals, not the totals", () => {
    const first = codexThreadTotals({ input_tokens: 30126, output_tokens: 18 });
    const second = codexThreadTotals({
      input_tokens: 60285,
      cache_read_input_tokens: 30123,
      output_tokens: 24,
    });
    expect(planTokensSince(NO_PLAN_TOKENS, first)).toEqual({
      input: 30126,
      cachedInput: 0,
      output: 18,
    });
    expect(planTokensSince(first, second)).toEqual({ input: 30159, cachedInput: 30123, output: 6 });
  });

  test("are unknown when the totals from before are, or went down", () => {
    const after = { input: 500, cachedInput: 0, output: 10 };
    expect(planTokensSince(null, after)).toBeNull();
    expect(planTokensSince({ input: 900, cachedInput: 0, output: 10 }, after)).toBeNull();
    expect(codexThreadTotals({})).toBeNull();
  });

  test("the thread's totals are read from its record", () => {
    const dir = scratch();
    const path = join(dir, "rollout.jsonl");
    const row = (total: object) =>
      JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: total } },
      });
    writeFileSync(
      path,
      [
        row({ input_tokens: 9138, cached_input_tokens: 0, output_tokens: 68 }),
        row({ input_tokens: 18406, cached_input_tokens: 9135, output_tokens: 92 }),
        // A row with the meter and no totals does not hide the one before it.
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null } }),
      ].join("\n"),
    );
    expect(threadTotalsFromRollout(path)).toEqual({ input: 18406, cachedInput: 9135, output: 92 });
  });
});

describe("the ledger books a run on a plan", () => {
  const DAY = "2026-12-18";
  const at = (h: number) => new Date(2026, 11, 18, h).getTime();

  test("a turn's result carries its tokens and the meter to the row", () => {
    const fields = resumedRunSpend({
      ok: true,
      claudeSessionId: "thread-1",
      planTokens: { input: 30159, cachedInput: 30123, output: 6 },
      planAllowance: { usedPercent: 18, resetsAtMs: 1798126839000 },
    });
    expect(fields.planTokens).toEqual({ input: 30159, cachedInput: 30123, output: 6 });
    expect(fields.planAllowance?.usedPercent).toBe(18);
    // A failed turn books neither.
    expect(resumedRunSpend({ ok: false }).planTokens).toBeUndefined();
  });

  test("the day's line counts plan runs apart from runs whose cost is unknown", () => {
    const ledger = new SpendLedger(scratch());
    ledger.record(
      {
        sessionKey: "imessage:dm:+15550100001",
        subsystem: "turn",
        model: "gpt-test-9",
        planTokens: { input: 30000, cachedInput: 20000, output: 400 },
        planAllowance: { usedPercent: 41, resetsAtMs: at(30) },
      },
      at(9),
    );
    ledger.record(
      {
        sessionKey: "imessage:dm:+15550100001",
        subsystem: "maintainer",
        model: "gpt-test-9",
        planTokens: { input: 5000, cachedInput: 0, output: 100 },
      },
      at(10),
    );
    ledger.record(
      { sessionKey: "imessage:dm:+15550100002", subsystem: "turn", costUsd: 1.5 },
      at(11),
    );
    // A Claude run whose total went down: its cost really is unknown.
    ledger.record({ sessionKey: "imessage:dm:+15550100002", subsystem: "turn" }, at(12));

    const day = costDay(ledger.database, DAY);
    expect(day.plan).toEqual({
      runs: 2,
      inputTokens: 35000,
      cachedTokens: 20000,
      outputTokens: 500,
    });
    expect(day.allowancePercent).toBe(41);
    expect(day.unknownCost).toBe(1);
    expect(day.spendUsd).toBe(1.5);
    const fields = costDayFields(day);
    expect(fields.plan_runs).toBe(2);
    expect(fields.plan_allowance).toBe("41%");
    expect(ledger.latestAllowance()).toEqual({ usedPercent: 41, resetsAtMs: at(30), atMs: at(9) });
  });

  test("a day with nothing on a plan has the line it had", () => {
    const ledger = new SpendLedger(scratch());
    ledger.record({ sessionKey: "imessage:dm:+15550100002", subsystem: "turn", costUsd: 2 }, at(9));
    const fields = costDayFields(costDay(ledger.database, DAY));
    expect(Object.keys(fields).some((key) => key.startsWith("plan_"))).toBe(false);
    expect(ledger.latestAllowance()).toBeNull();
  });
});

describe("the operator is told as the allowance fills", () => {
  const MARKS = [75, 90];
  const window = 1798126839000;

  test("once for each mark passed in a window", () => {
    const none = { resetsAtMs: null, marks: [] };
    expect(markPassed({ usedPercent: 60, resetsAtMs: window }, MARKS, none)).toBeNull();
    const first = markPassed({ usedPercent: 76, resetsAtMs: window }, MARKS, none);
    expect(first?.mark).toBe(75);
    expect(markPassed({ usedPercent: 80, resetsAtMs: window }, MARKS, first!.told)).toBeNull();
    const second = markPassed({ usedPercent: 91, resetsAtMs: window }, MARKS, first!.told);
    expect(second?.mark).toBe(90);
    expect(markPassed({ usedPercent: 99, resetsAtMs: window }, MARKS, second!.told)).toBeNull();
    // A jump past both is one message, and both are told.
    expect(markPassed({ usedPercent: 95, resetsAtMs: window }, MARKS, none)?.told.marks).toEqual([
      75, 90,
    ]);
  });

  test("a new window starts the telling over", () => {
    const told = { resetsAtMs: window, marks: [75, 90] };
    const next = window + 7 * 24 * 3600 * 1000;
    expect(markPassed({ usedPercent: 10, resetsAtMs: next }, MARKS, told)).toBeNull();
    expect(markPassed({ usedPercent: 78, resetsAtMs: next }, MARKS, told)?.mark).toBe(75);
    // With no reset time to go by, a meter back under what was told is one.
    const blind = { resetsAtMs: null, marks: [75, 90] };
    expect(markPassed({ usedPercent: 92, resetsAtMs: null }, MARKS, blind)).toBeNull();
    expect(markPassed({ usedPercent: 76, resetsAtMs: null }, MARKS, blind)?.told.marks).toEqual([
      75,
    ]);
  });

  test("the newest reading in the ledger is what is checked, whoever booked it", async () => {
    const dataDir = scratch();
    const now = Date.now();
    const sent: string[] = [];
    const alert = {
      sendText: async (p: { signature: string; text: string }) => {
        sent.push(`${p.signature} ${p.text}`);
        return true;
      },
    };
    const check = () =>
      watchPlanAllowance({
        dataDir,
        marks: MARKS,
        model: "gpt-test-9",
        alert,
        readMeter: null,
        nowMs: now,
      });
    const { getSpendLedger } = await import("../src/spend/ledger.ts");
    const book = (usedPercent: number, subsystem: string) =>
      getSpendLedger(dataDir).record(
        {
          sessionKey: "imessage:dm:+15550100001",
          subsystem,
          planTokens: { input: 1, cachedInput: 0, output: 1 },
          planAllowance: { usedPercent, resetsAtMs: window },
        },
        now - 1000,
      );

    expect(await check()).toBeNull();
    book(40, "turn");
    expect(await check()).toBeNull();
    // A sub-agent's runner booked this one; the turn that ends next sees it.
    book(77, "agent");
    expect(await check()).toBe(75);
    expect(await check()).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("at 77%");
    expect(sent[0]).toContain("gpt-test-9");
    expect(JSON.parse(readFileSync(planAllowanceStatePath(dataDir), "utf8")).marks).toEqual([75]);
    // No marks set, or a reading too old to say anything: nothing is sent.
    book(95, "turn");
    expect(
      await watchPlanAllowance({
        dataDir,
        marks: [],
        model: "x",
        alert,
        readMeter: null,
        nowMs: now,
      }),
    ).toBeNull();
    expect(
      await watchPlanAllowance({
        dataDir,
        marks: MARKS,
        model: "x",
        alert,
        readMeter: null,
        nowMs: now + 7 * 3600 * 1000,
      }),
    ).toBeNull();
    expect(await check()).toBe(90);
  });

  test("a run that left no reading has the CLI asked, and the answer booked against it", async () => {
    const dataDir = scratch();
    const { getSpendLedger } = await import("../src/spend/ledger.ts");
    const ledger = getSpendLedger(dataDir);
    let now = Date.now();
    const sent: string[] = [];
    const alert = {
      sendText: async (p: { signature: string; text: string }) => {
        sent.push(p.text);
        return true;
      },
    };
    let asked = 0;
    let meter: { usedPercent: number; resetsAtMs: number | null } | null = {
      usedPercent: 78,
      resetsAtMs: window,
    };
    const check = () =>
      watchPlanAllowance({
        dataDir,
        marks: MARKS,
        model: "gpt-test-9",
        alert,
        readMeter: async () => {
          asked++;
          return meter;
        },
        nowMs: now,
      });
    // A background call: tokens, no thread, so no reading.
    const background = () =>
      ledger.record(
        {
          sessionKey: "imessage:dm:+15550100001",
          subsystem: "maintainer",
          planTokens: { input: 900, cachedInput: 0, output: 40 },
        },
        now - 1000,
      );

    // Nothing has run on the plan: the CLI is not asked.
    ledger.record({ sessionKey: "imessage:dm:+15550100001", subsystem: "turn", costUsd: 1 }, now);
    expect(await check()).toBeNull();
    expect(asked).toBe(0);

    background();
    expect(ledger.planRunWithoutAllowance()).not.toBeNull();
    expect(await check()).toBe(75);
    expect(asked).toBe(1);
    expect(sent[0]).toContain("at 78%");
    // Booked against that run: the day's line and the next check read it there.
    expect(ledger.latestAllowance()?.usedPercent).toBe(78);
    expect(ledger.planRunWithoutAllowance()).toBeNull();
    expect(await check()).toBeNull();
    expect(asked).toBe(1);

    // Another background run a minute later: too soon to ask again.
    now += 60_000;
    background();
    meter = { usedPercent: 93, resetsAtMs: window };
    expect(await check()).toBeNull();
    expect(asked).toBe(1);
    // Past the interval it is asked, and the next mark is told.
    now += 5 * 60_000;
    expect(await check()).toBe(90);
    expect(asked).toBe(2);

    // A CLI that cannot say leaves the last reading standing and nothing booked.
    now += 6 * 60_000;
    background();
    meter = null;
    expect(await check()).toBeNull();
    expect(asked).toBe(3);
    expect(ledger.planRunWithoutAllowance()).not.toBeNull();
    expect(ledger.latestAllowance()?.usedPercent).toBe(93);
  });
});

describe("the plan's meter, asked of the CLI", () => {
  const fake = join(import.meta.dir, "fixtures", "fake-codex-app-server.ts");
  const ask = async (mode: string, timeoutMs = 5000) => {
    const { readCodexMeter } = await import("../src/codex/meter.ts");
    return readCodexMeter({ command: [process.execPath, fake, mode], timeoutMs });
  };

  test("the handshake, then the read: the same window and reset time a rollout carries", async () => {
    expect(await ask("ok")).toEqual({ usedPercent: 19, resetsAtMs: 1798126839 * 1000 });
  });

  test("no plan, no answer and no CLI are all null, never a throw", async () => {
    expect(await ask("signed-out")).toBeNull();
    expect(await ask("silent", 300)).toBeNull();
    const { readCodexMeter, meterFromAnswer } = await import("../src/codex/meter.ts");
    expect(
      await readCodexMeter({ command: ["/nonexistent/codex-cli"], timeoutMs: 2000 }),
    ).toBeNull();
    expect(meterFromAnswer(null)).toBeNull();
    expect(meterFromAnswer({ rateLimits: { primary: { usedPercent: 4 } } })).toEqual({
      usedPercent: 4,
      resetsAtMs: null,
    });
  });

  test("both places that book a run hand the watcher the real read", () => {
    for (const file of ["src/channels/turn.ts", "src/scheduler/fire.ts"]) {
      const source = readFileSync(join(import.meta.dir, "..", file), "utf8");
      expect(source).toContain('import { readCodexMeter } from "../codex/meter.ts";');
      expect(source).toContain("readMeter: readCodexMeter,");
    }
  });
});

describe("every place that books a background call books its tokens", () => {
  test("a caller that passes the call's dollars passes its plan tokens beside them", () => {
    const root = join(import.meta.dir, "..");
    // One pattern a folder: a brace group with a slash in it matched nothing.
    const files = ["src/**/*.ts", "scripts/**/*.ts", "integrations/*/src/**/*.ts"].flatMap(
      (pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })],
    );
    expect(files.length).toBeGreaterThan(300);
    const missing: string[] = [];
    let seen = 0;
    // Asked of OpenRouter, which bills each call in dollars: there is no plan.
    const billed = new Set(["src/topics/start.ts"]);
    for (const file of files.filter((f) => !billed.has(f))) {
      const text = readFileSync(join(import.meta.dir, "..", file), "utf8");
      for (const m of text.matchAll(/recordSpend\([^;]*?costUsd: (\w+)\.costUsd,/gs)) {
        seen += 1;
        const end = text.indexOf("});", m.index);
        if (!text.slice(m.index, end).includes(`planTokens: ${m[1]}.planTokens`)) {
          missing.push(`${file}: ${m[1]}`);
        }
      }
    }
    expect(seen).toBeGreaterThanOrEqual(8);
    expect(missing).toEqual([]);
  });
});

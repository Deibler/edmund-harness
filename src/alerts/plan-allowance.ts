/**
 * Tell the operator as a plan's allowance fills.
 *
 * A model on a subscription (Codex on a ChatGPT plan) is not billed by the
 * call. What runs out is the plan's allowance for its window, and when it
 * does every turn on that model fails until the window starts over. The
 * stream says nothing before that turn; the meter is in the thread's own
 * record, and each run that reads it books the reading in the spend ledger.
 * This reads the newest one, whoever booked it, and texts once for each
 * mark passed in a window.
 *
 * A background call keeps no thread, so it books tokens and no reading.
 * When the newest run on the plan is one of those, the CLI is asked
 * (`readMeter`) and its answer is booked against that run.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type PlanAllowance, getSpendLedger } from "../spend/ledger.ts";
import { log } from "../util/log.ts";

/** A reading older than this says nothing about now. */
const READING_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** The CLI is asked at most this often: the meter moves by a point in
 *  millions of tokens, and a background role can run every few seconds. */
const METER_ASK_EVERY_MS = 5 * 60 * 1000;
const askedAt = new Map<string, number>();

/**
 * The newest reading. When the newest run on the plan left none, the CLI is
 * asked and what it says is booked against that run.
 */
async function newestReading(
  dataDir: string,
  now: number,
  readMeter: (() => Promise<PlanAllowance | null>) | null,
): Promise<PlanAllowance | null> {
  const ledger = getSpendLedger(dataDir);
  const owed = readMeter ? ledger.planRunWithoutAllowance(now - READING_MAX_AGE_MS) : null;
  if (
    owed &&
    readMeter &&
    now - (askedAt.get(dataDir) ?? Number.NEGATIVE_INFINITY) >= METER_ASK_EVERY_MS
  ) {
    askedAt.set(dataDir, now);
    const fresh = await readMeter();
    if (fresh) {
      ledger.setAllowance(owed.id, fresh);
      return fresh;
    }
  }
  return ledger.latestAllowance(now - READING_MAX_AGE_MS);
}

type Told = { resetsAtMs: number | null; marks: number[] };

export function planAllowanceStatePath(dataDir: string): string {
  return join(dataDir, "state", "plan-allowance.json");
}

function readTold(path: string): Told {
  try {
    if (!existsSync(path)) return { resetsAtMs: null, marks: [] };
    const told = JSON.parse(readFileSync(path, "utf8")) as Partial<Told>;
    return {
      resetsAtMs: typeof told.resetsAtMs === "number" ? told.resetsAtMs : null,
      marks: Array.isArray(told.marks) ? told.marks.filter((m) => typeof m === "number") : [],
    };
  } catch {
    return { resetsAtMs: null, marks: [] };
  }
}

/**
 * The mark this reading passes that has not been told in this window, or
 * null. A new window (another reset time, or a meter back under every mark
 * told) starts the telling over.
 */
export function markPassed(
  reading: PlanAllowance,
  marks: readonly number[],
  told: Told,
): { mark: number; told: Told } | null {
  const sameWindow =
    reading.resetsAtMs !== null && told.resetsAtMs !== null
      ? reading.resetsAtMs === told.resetsAtMs
      : told.marks.every((mark) => reading.usedPercent >= mark);
  const already = sameWindow ? told.marks : [];
  const passed = marks.filter((mark) => reading.usedPercent >= mark && !already.includes(mark));
  if (passed.length === 0) return null;
  return {
    mark: Math.max(...passed),
    // Every mark at or under the reading is told by this one message.
    told: {
      resetsAtMs: reading.resetsAtMs,
      marks: [...new Set([...already, ...passed])].sort((a, b) => a - b),
    },
  };
}

function allowanceText(reading: PlanAllowance, model: string): string {
  const resets = reading.resetsAtMs
    ? ` It starts over ${new Date(reading.resetsAtMs).toLocaleString("en-US", {
        weekday: "short",
        hour: "numeric",
        minute: "2-digit",
      })}.`
    : "";
  return [
    `The ChatGPT plan's allowance is at ${Math.round(reading.usedPercent)}%.${resets}`,
    `At 100% every turn on a GPT model fails until then (set here: ${model}).`,
    "To keep answering, set that model to a Claude one in config.toml and restart.",
  ].join(" ");
}

/**
 * Check the newest reading and text the operator when it passes a mark.
 * Called after a turn or a scheduled job is booked. Never throws.
 */
export async function watchPlanAllowance(opts: {
  dataDir: string;
  /** `[codex] allowance_alert_percent`. Empty turns the alert off. Tests
   *  build configs by hand, so it may be missing: that is off too. */
  marks: readonly number[] | undefined;
  model: string;
  alert: {
    sendText(p: { category: string; signature: string; text: string }): Promise<boolean>;
  } | null;
  /** Asks the CLI for the meter (`readCodexMeter`), for a run that left no
   *  reading. Required, so a new caller cannot leave background-only roles
   *  unread; null where there is no CLI to ask. */
  readMeter: (() => Promise<PlanAllowance | null>) | null;
  nowMs?: number;
}): Promise<number | null> {
  try {
    if (!opts.alert || !opts.marks || opts.marks.length === 0) return null;
    const now = opts.nowMs ?? Date.now();
    const reading = await newestReading(opts.dataDir, now, opts.readMeter);
    if (!reading) return null;
    const path = planAllowanceStatePath(opts.dataDir);
    const passed = markPassed(reading, opts.marks, readTold(path));
    if (!passed) return null;
    // Written before the send is awaited: two turns ending together must not
    // both tell it.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(passed.told));
    renameSync(`${path}.tmp`, path);
    log.warn("codex", "the plan's allowance passed a mark", {
      used: `${reading.usedPercent}%`,
      mark: passed.mark,
    });
    await opts.alert.sendText({
      category: "plan-allowance",
      signature: `${passed.mark}:${reading.resetsAtMs ?? "window"}`,
      text: allowanceText(reading, opts.model),
    });
    return passed.mark;
  } catch (err) {
    log.warn("codex", "could not check the plan's allowance", {
      error: (err as Error).message.slice(0, 200),
    });
    return null;
  }
}

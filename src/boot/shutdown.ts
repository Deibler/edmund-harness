import { log } from "../util/log.ts";

export type StopStep = {
  what: string;
  stop: () => unknown;
  /** The longest this one is waited for, when the time left allows more. */
  waitMs?: number;
};

/**
 * Stop the daemon, inside the 5 s launchd gives it (`exit timeout = 5` in
 * `launchctl print`; then SIGKILL).
 *
 * Until 2026-12-31 the steps were one function: a step that threw skipped the
 * rest, a second signal ran them all again beside the first, and the security
 * watch, third in line, could wait 45 s for its judge, so launchd killed the
 * daemon with its workers undrained and its message cursors unsaved.
 *
 * Every step is started, in order, whatever the ones before it did. One that
 * takes too long is left behind and named in the log. `last` runs after all of
 * them with a wait of its own: what is only in memory is written there.
 */
export function stopInOrder(plan: {
  steps: readonly StopStep[];
  last: readonly StopStep[];
  /** How long all of `steps` may be waited for together. */
  budgetMs: number;
  exit: () => void;
}): () => Promise<void> {
  let stopping: Promise<void> | null = null;
  const run = async () => {
    log.info("shutdown", "shutting down");
    const until = Date.now() + plan.budgetMs;
    for (const step of plan.steps) {
      const left = Math.max(0, until - Date.now());
      await attempt(step, Math.min(left, step.waitMs ?? left));
    }
    for (const step of plan.last) await attempt(step, step.waitMs ?? 0);
    plan.exit();
  };
  return () => {
    stopping ??= run();
    return stopping;
  };
}

async function attempt({ what, stop }: StopStep, waitMs: number): Promise<void> {
  const failed = (err: unknown) =>
    log.error("shutdown", "a step failed; the rest go on", {
      step: what,
      err: err instanceof Error ? err.message : String(err),
    });
  try {
    const done = stop();
    if (!(done instanceof Promise)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), waitMs);
    });
    const ended = await Promise.race([done.catch(failed), late]);
    clearTimeout(timer);
    if (ended === "late") log.warn("shutdown", "a step was left behind", { step: what, waitMs });
  } catch (err) {
    failed(err);
  }
}

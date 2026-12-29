import type { CronStore } from "../cron/store.ts";

/**
 * What a conversation is woken with when something it started in the
 * background has news: helpers through news.ts, tool jobs through
 * background/wake-up.ts.
 */

/** Written by news.ts, which puts every result and question in the text. */
export const NEWS_HEAD = "News from your helpers";
export const MERGED_HEAD = "Several background results arrived together";
export const TOOL_JOB_HEAD = "Background tool job";

/** Something background work has to say: a helper's news, a tool job's result. */
export function isResultEvent(event: string): boolean {
  return [NEWS_HEAD, MERGED_HEAD, TOOL_JOB_HEAD].some((head) => event.startsWith(head));
}

/**
 * One event for completions that land together. A fan-out of solo agents
 * used to wake the parent once per agent: 85 of 234 completion wake-ups
 * since May arrived within two minutes of another for the same chat, up to
 * 19 in a row, each a full turn.
 */
export function mergeCompletionEvents(pending: string, next: string): string {
  const blocks = pending.startsWith(MERGED_HEAD)
    ? pending.split(/\n\n--- \d+ ---\n/).slice(1)
    : [pending];
  // Two that were each merged already become one list, not a list in a list.
  blocks.push(
    ...(next.startsWith(MERGED_HEAD) ? next.split(/\n\n--- \d+ ---\n/).slice(1) : [next]),
  );
  return [
    `${MERGED_HEAD} (${blocks.length}). Handle them in one reply: lead with what matters most, and don't send a separate message per result.`,
    ...blocks.map((b, i) => `\n--- ${i + 1} ---\n${b}`),
  ].join("\n");
}

/** Fire this long after the latest completion in a burst... */
export const COMPLETION_DEBOUNCE_MS = 20_000;
/** ...and never later than this after the first. */
export const COMPLETION_MAX_WAIT_MS = 90_000;

/**
 * The one way a background result reaches the conversation that asked for it:
 * merged into a result wake-up that has not fired yet, or scheduled as a new
 * one. One that has fired and is waiting behind a running turn takes the
 * later ones in when its turn comes (scheduler/scheduler.ts `takeWaiting`).
 * Measured on 234 past completions: 49 fewer wake-up turns, and a lone
 * completion fires about 18s later than the 2s it used to.
 */
export function queueCompletionWakeUp(
  crons: Pick<CronStore, "coalesceOnce" | "cancelPokes">,
  sessionKey: string,
  event: string,
  delayMs = COMPLETION_DEBOUNCE_MS,
): number {
  crons.coalesceOnce({
    sessionKey,
    systemEvent: event,
    delayMs,
    maxDelayMs: COMPLETION_MAX_WAIT_MS,
    canMerge: isResultEvent,
    merge: mergeCompletionEvents,
  });
  // A self-poke was only a safety net for the work that just finished.
  return crons.cancelPokes(sessionKey);
}

import type { SessionKey } from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import { log } from "../util/log.ts";
import type { CronStore } from "./store.ts";

/**
 * Inbound-retry crons are the one-shot rows `scheduleInboundRetry`
 * (channels/turn/resend.ts) queues after a failed inbound turn. They share the
 * generic `[Retry n/m]` prefix with scheduled-event retries (daily briefs
 * etc.), so detection keys on the distinctive body line too — we must never
 * cancel a legitimate scheduled-event retry just because a chat turn
 * succeeded.
 */
const INBOUND_RETRY_RE = /^\[Retry \d+\/\d+\] A prior turn from /;

/**
 * The event as it was before it failed and was queued again. What an event is
 * (a relay and how deep, a finished result, a page to hand over) is told by
 * how it begins, and a retry begins with its mark: read past it.
 */
export const withoutRetryMark = (systemEvent: string): string =>
  systemEvent.replace(/^\[Retry \d+\/\d+\]\s+/, "");

export function isInboundRetryEvent(systemEvent: string): boolean {
  return INBOUND_RETRY_RE.test(systemEvent);
}

/**
 * Should this inbound-retry fire be skipped because the burst it was queued
 * for has since been answered?
 *
 * Two conditions, both required:
 *  - the session's last outbound postdates its last inbound (the classic
 *    "burst answered" check), AND
 *  - that outbound landed AFTER this retry was queued.
 *
 * The second condition matters because mid-turn tool sends (send_message /
 * send_attachment) bump last_outbound_ms at send time. A heads-up sent
 * BEFORE the turn failed ("on it, gimme a sec" → crash) must not count as
 * the answer — the retry is the model's chance to resume and decide for
 * itself whether the user still needs anything; the retry envelope already
 * tells it "if you completed via tool calls, just finish naturally". Only
 * an outbound that landed after the failure proves a later turn (recovery,
 * fresh inbound, outbox flush) actually handled the burst.
 */
export function inboundRetryAlreadyAnswered(
  job: { systemEvent: string; createdAt: number },
  session: { lastInboundMs: number; lastOutboundMs: number },
): boolean {
  if (!isInboundRetryEvent(job.systemEvent)) return false;
  return session.lastOutboundMs >= session.lastInboundMs && session.lastOutboundMs >= job.createdAt;
}

/**
 * Cancel every active inbound-retry cron for a session. Called after a turn
 * DELIVERS to the user (normal path or recovery path): the burst the retry
 * was queued for has been answered, so letting it fire would re-invoke the
 * model on a stale failure and produce a second, out-of-context reply —
 * the "stale loop" pattern. Returns the number cancelled.
 */
export function cancelInboundRetries(crons: CronStore, sessionKey: string): number {
  let n = 0;
  try {
    for (const job of crons.listActive(sessionKey)) {
      if (!isInboundRetryEvent(job.systemEvent)) continue;
      try {
        if (crons.cancel(job.id)) n++;
      } catch {}
    }
  } catch (err) {
    log.warn("cron", "inbound-retry cancel failed", {
      session: sessionKey,
      err: String(err).slice(0, 120),
    });
  }
  if (n > 0) {
    log.info("cron", "cancelled stale inbound retries", { session: sessionKey, count: n });
  }
  return n;
}

/**
 * Did this delivery settle the burst it was for? A reply that went out did,
 * and so did one that was dropped on purpose: `KEEP_QUIET`, a silence-intent
 * line the sanitizer collapsed, a reply the security watch held back. Only a
 * failed send leaves the burst owed.
 *
 * A chosen silence used to leave the chat looking unanswered, so the sweeper
 * ran a recovery turn on the same messages about two minutes later: 23 of 27
 * recovery turns in 16 days (to 2026-12-05) followed one, and 6 of them sent
 * the message the model had decided not to send.
 */
export function deliverySettles(delivery: { sent: number; silenced: boolean }): boolean {
  return delivery.sent > 0 || delivery.silenced;
}

/**
 * Record that a session's burst is settled, at `answeredAtMs`. Every path
 * that ends a burst without leaving it owed calls this: the live turn, a
 * recovery turn, an inbound-retry fire, the outbox drainer.
 *
 * The stamp only moves `last_outbound_ms` forward (the column is shared with
 * mid-turn tool sends). Queued inbound retries are cancelled only when the
 * session then owes nothing, because a burst that arrived after
 * `answeredAtMs` is still waiting for its answer.
 */
export function settleBurst(
  state: Pick<StateStore, "noteToolSend" | "getSession">,
  crons: CronStore | null,
  sessionKey: SessionKey,
  answeredAtMs: number = Date.now(),
): void {
  state.noteToolSend(sessionKey, answeredAtMs);
  if (!crons) return;
  const session = state.getSession(sessionKey);
  if (session && session.lastOutboundMs >= session.lastInboundMs) {
    cancelInboundRetries(crons, sessionKey);
  }
}

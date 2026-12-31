import { isPermanentSendError } from "../../imessage/send.ts";
import { chatIdFromKey } from "../../sessions/key.ts";
import { holdOutbox } from "../../sessions/outbox-hold.ts";
import { shortSession } from "../../util/log.ts";
import { deliverReply } from "../deliver.ts";
import { scheduleLostReplyResend } from "./resend.ts";
import type { Turn } from "./state.ts";

/**
 * Outbox drain. A previous turn produced a reply that failed to send
 * (the imsg IMCore bridge had wedged). The in-band auto-heal already
 * tried; this is the second chance, now that wall time has passed and
 * `imsg launch` may have re-injected the dylib (recovery sweeper) or
 * the dylib spontaneously recovered. If it flushes here, we DO NOT
 * re-invoke the model on the new inbound on this tick — that was the
 * source of the duplicate-reply cascade. The new batch gets a turn of
 * its own instead: it is enqueued again.
 *
 * False when this turn ends here.
 */
export async function flushQueuedReply(turn: Turn): Promise<boolean> {
  const { key, batch, first, isGroup, session, deps } = turn;
  const { config, state, echoes } = deps;

  const queued = await holdOutbox(key, async () => {
    const outbox = state.getOutbox(key);
    if (!outbox) return null;
    const flush = await deliverReply(
      {
        to: outbox.isGroup === 1 ? outbox.chatGuid : chatIdFromKey(key),
        isGroup: outbox.isGroup === 1,
        text: outbox.replyText,
        chatGuid: outbox.chatGuid,
      },
      config,
      echoes,
    );
    if (flush.sent > 0) state.clearOutbox(key);
    return { outbox, flush };
  });
  if (!queued) return true;
  const { outbox, flush } = queued;
  if (flush.sent > 0) {
    state.upsertSession({
      sessionKey: key,
      claudeSessionId: turn.claudeSessionId,
      chatGuid: first.chatGuid,
      isGroup: isGroup ? 1 : 0,
      // Preserve the original lastInboundMs; just record that an
      // outbound has now landed.
      lastInboundMs: session?.lastInboundMs ?? batch[batch.length - 1]!.timestampMs,
      lastOutboundMs: Date.now(),
    });
    state.clearError(key);
    console.log(
      `[outbox] ${shortSession(key)} flushed ${outbox.replyText.length}ch (was queued ${Math.round((Date.now() - outbox.firstFailedMs) / 1000)}s, ${outbox.attemptCount} attempts) — re-queueing inbound`,
    );
    // The new inbound that triggered this turn still needs to be
    // answered, but in a FRESH turn so the model sees the flushed
    // reply as its prior assistant turn (which is true — it produced
    // that reply earlier). Re-enqueue and bail out of this invocation.
    for (const m of batch) deps.pipeline?.enqueue(key, m);
    return false;
  }
  // Flush still failing. Permanent (content) error? Retrying the same
  // text will fail forever — clear the outbox, queue a retry cron that
  // tells the model its reply never landed and why, and CONTINUE this
  // turn so the fresh inbound is answered now instead of deferring to
  // the sweeper's 30-min cooldown.
  if (flush.errors.length > 0 && flush.errors.every((e) => isPermanentSendError(e))) {
    state.clearOutbox(key);
    state.clearError(key);
    scheduleLostReplyResend(deps.crons, key, {
      replyText: outbox.replyText,
      error: flush.errors[0] ?? "unknown",
    });
    console.warn(
      `[outbox] ${shortSession(key)} flush hit permanent error (${flush.errors[0]?.slice(0, 100) ?? "no err"}) — outbox cleared, resend cron queued, continuing turn`,
    );
  } else {
    // Recoverable (bridge wedge / transient). Don't invoke the model —
    // that would generate ANOTHER reply on top of the queued one and
    // produce conflicting bubbles when the bridge eventually recovers.
    // Bail without re-enqueueing: the sweeper loads unanswered rows
    // directly from chat.db (via `loadUnansweredInbound`), so the new
    // inbound is not lost — it'll surface through the recovery path once
    // the `send_failed` healer relaunches Messages. Re-enqueueing would
    // tight-loop because the next handleBatchInner would hit the same
    // wedge.
    //
    // Record the new inbound first. The sweeper only looks at a session
    // whose last inbound is newer than its last outbound, and the outbox
    // drainer stamps the outbound at the failed reply's time once it gets
    // through: unrecorded, this message would look answered by a reply
    // composed before it arrived.
    state.markTurnStart({
      sessionKey: key,
      claudeSessionId: turn.claudeSessionId,
      chatGuid: first.chatGuid,
      isGroup: isGroup ? 1 : 0,
      lastInboundMs: batch[batch.length - 1]!.timestampMs,
    });
    console.warn(
      `[outbox] ${shortSession(key)} flush failed (${flush.errors[0]?.slice(0, 100) ?? "no err"}); deferring to recovery sweeper`,
    );
    return false;
  }
  return true;
}

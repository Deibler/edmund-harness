/** A message to the conversation itself, for a reply that was lost or a turn that failed. */
import type { CronStore } from "../../cron/store.ts";
import type { SessionKey } from "../../sessions/key.ts";

/**
 * Queue a one-shot cron telling the model its reply never reached the user
 * (permanent send error — the CLI rejected the payload itself) and asking it
 * to re-send in a format that avoids the error.
 *
 * DELIBERATELY DISTINCT from scheduleInboundRetry: inbound-retry crons
 * (`[Retry n/m] A prior turn from …`) are cancelled the moment ANY send for
 * the session succeeds (cancelInboundRetries — "the burst is answered").
 * But a lost outbound stays lost no matter what else got delivered — this
 * event must survive unrelated successful sends, so it uses its own prefix
 * that isInboundRetryEvent does not match.
 */
export function scheduleLostReplyResend(
  crons: CronStore,
  sessionKey: SessionKey,
  ctx: { replyText: string; error: string },
): void {
  try {
    const errShort = ctx.error.replace(/\s+/g, " ").trim().slice(0, 200);
    const lost = ctx.replyText.trim().slice(0, 1000);
    const event = [
      "[Undelivered reply] A reply you previously composed for this chat failed to send and has been discarded — the user never saw it.",
      `Send error: ${errShort}`,
      "",
      "The undelivered reply was:",
      ...lost.split("\n").map((l) => `  | ${l}`),
      "",
      'Re-send that content now, reformatted so the send succeeds. This error class means the message body itself couldn\'t be handled by the send pipeline — e.g. try a single-line format (commas, or "1) … 2) …") instead of raw line breaks.',
      "If the conversation has clearly moved past it and re-sending would be confusing, you may skip it (produce no text).",
    ].join("\n");
    const job = crons.create({
      sessionKey,
      systemEvent: event,
      schedule: { kind: "once", atMs: Date.now() + 30_000 },
    });
    console.log(
      `[claude] scheduled lost-reply resend ${job.id} for ${sessionKey} at ${new Date(job.nextFireMs).toISOString()}`,
    );
  } catch (err) {
    console.error(`[claude] failed to schedule lost-reply resend: ${String(err).slice(0, 200)}`);
  }
}

/**
 * Insert a cron row so the scheduler re-fires this session in 30s. The
 * event text tells the model that the prior turn didn't complete and asks
 * it to recover — either finish the work or apologize to the user for the
 * delay. The cron flows through fireJob, which has its own MAX_RETRIES
 * cap (3 × 5min), so total recovery window is ~15 minutes before we give
 * up and drop the turn.
 */
export function scheduleInboundRetry(
  crons: CronStore,
  sessionKey: SessionKey,
  ctx: { senderLabel: string; lastMessage: string; error: string },
): void {
  try {
    const errShort = ctx.error.replace(/\s+/g, " ").trim().slice(0, 200);
    const lastMsg = ctx.lastMessage.trim().slice(0, 200) || "(no text)";
    const event = [
      `[Retry 1/3] A prior turn from ${ctx.senderLabel} did not complete.`,
      `Error: ${errShort}`,
      ``,
      `Their last message was: ${lastMsg}`,
      ``,
      `Resume the session and check whether you made progress before the failure.`,
      `If you completed the task via tool calls (send_message, send_attachment, etc.), the user already saw the result — just finish with any natural follow-up.`,
      `Otherwise, reply now with either the answer or a short apology for the delay.`,
    ].join("\n");
    const job = crons.create({
      sessionKey,
      systemEvent: event,
      schedule: { kind: "once", atMs: Date.now() + 30_000 },
    });
    console.log(
      `[claude] scheduled inbound retry ${job.id} for ${sessionKey} at ${new Date(job.nextFireMs).toISOString()}`,
    );
  } catch (err) {
    console.error(`[claude] failed to schedule inbound retry: ${String(err).slice(0, 200)}`);
  }
}

import { isOperatorActionable, isRetryable } from "../../alerts/operator-alert.ts";
import { type InboundMessage, isChipInTurn } from "../../imessage/types.ts";
import type { TypingSession } from "../../imessage/typing.ts";
import type { ModelRunResult } from "../../model/runner.ts";
import { shortSession } from "../../util/log.ts";
import { scheduleInboundRetry } from "./resend.ts";
import type { Turn } from "./state.ts";

/** A run that ended without an answer: who is told, and how the messages get another try. */
export async function runFailed(
  turn: Turn,
  result: Extract<ModelRunResult, { ok: false }>,
  run: {
    interrupted: boolean;
    isCoalesce: boolean;
    retryingDraft: boolean;
    /** Every message the turn has taken in so far, and the ones of this pass. */
    folded: InboundMessage[];
    cleaned: InboundMessage[];
    typing: TypingSession | null;
  },
): Promise<void> {
  const { key, batch, senderLabel, mirrorTurn, callVoice, deps } = turn;
  const { state } = deps;
  const { interrupted, folded, cleaned, typing } = run;

  // Errored before the model produced a reply — stop the bubble if it
  // was up, otherwise it'd pulse for ~30s after the operator alert.
  typing?.stop();
  // Still persist the provider thread id if the CLI created one before
  // failing. Otherwise every retry cold-starts with the same derived
  // UUID and hits "already in use".
  if (result.claudeSessionId) state.setClaudeSessionId(key, result.claudeSessionId);
  if (interrupted) {
    console.log(`[model] ${shortSession(key)} interrupted by user`);
    if (mirrorTurn) {
      await deps.mirrorLifecycle?.onSettled(turn.id, "interrupted");
    }
    callVoice?.onTurnSettled(turn.id, "interrupted");
    return;
  }
  console.error(`[model] error for ${key}: ${result.error}`);
  const actionable = isOperatorActionable(result.error);
  if (actionable) {
    await deps.alert.notify({
      category: "model runner error (user won't get a reply)",
      error: result.error,
      context: { session: key, sender: senderLabel },
    });
  }
  // No revised answer exists. A correction can invalidate the entire
  // draft. Retry all uncovered rows together, including media, through
  // the regular pipeline. A failure on that first pass uses the normal
  // bounded retry below. Never settle or send for the failed revision.
  // A validation failure must not run again. Quota or configuration
  // failures need time for the operator to act, so use the delayed retry.
  const retryable = isRetryable(result.error) && !isChipInTurn(folded);
  if (run.isCoalesce && deps.pipeline && !run.retryingDraft && retryable && !actionable) {
    folded.forEach((message, i) => {
      deps.pipeline?.enqueue(key, {
        ...message,
        retryingDraft: i < batch.length ? "original" : "follow-up",
      });
    });
  } else if (retryable) {
    scheduleInboundRetry(deps.crons, key, {
      senderLabel,
      lastMessage: cleaned[cleaned.length - 1]?.text ?? "",
      error: result.error,
    });
  }
  if (mirrorTurn) await deps.mirrorLifecycle?.onSettled(turn.id, "error");
  callVoice?.onTurnSettled(turn.id, "error");
  deps.website?.failed(key);
}

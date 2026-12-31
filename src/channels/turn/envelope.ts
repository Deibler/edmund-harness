import { pickOffer } from "../../announce/offer.ts";
import { freshFireBlock } from "../../cron/fresh-notes.ts";
import { chipInExamples } from "../../gating/chip-in-examples.ts";
import type { BufferedMessage } from "../../guests/store.ts";
import { getChatDisplayName } from "../../imessage/participants.ts";
import { type InboundMessage, isChipInTurn } from "../../imessage/types.ts";
import type { MirrorEnvelopeBlockFn } from "../../integrations/contracts.ts";
import { integrationExport } from "../../integrations/optional.ts";
import { recallLogSegment } from "../../memory/auto-recall.ts";
import { listRecentReceived } from "../../persona/recent-received.ts";
import { chatIdFromKey, isMirrorSession, isSmsSession, taskOf } from "../../sessions/key.ts";
import { aside } from "../../util/aside.ts";
import { shortSession } from "../../util/log.ts";
import { buildEnvelope } from "../envelope.ts";
import { buildDowntimeNudge, buildReactionLines, groupRoster } from "../history.ts";
import type { TurnSend } from "../turn-sends.ts";
import { senderLabelFor } from "./inbound-text.ts";
import type { Found, Gathered } from "./lookups.ts";
import { coalesceNote, guestBufferNote, newsOfTasks } from "./notes.ts";
import { type Pass, type Turn, offerDeps } from "./state.ts";

/** Word-boundary keywords that signal the inbound text plausibly refers to
 *  media in the sandbox. Conservative; bare demonstratives like "this" /
 *  "that" are intentionally excluded — too many false positives ("this is
 *  great"). The model can always call `list_attachments` if it needs them. */
const MEDIA_REFERENCE_RE =
  /\b(image|images|photo|photos|picture|pictures|pic|pics|video|videos|clip|clips|screenshot|file|files|pdf|attachment|attachments|attach)\b/i;

/**
 * Should the per-turn envelope include the "Recent media in this chat's
 * sandbox" block? Most turns don't — it's dead weight when the user just
 * asked a text question. Inject only when there's a real reason to.
 */
function turnNeedsRecentMedia(
  inboundImagePaths: string[],
  pendingAttachments: string[],
  replies: Map<string, unknown>,
  cleaned: InboundMessage[],
): boolean {
  if (inboundImagePaths.length > 0) return true;
  if (pendingAttachments.length > 0) return true;
  if (replies.size > 0) return true;
  for (const m of cleaned) {
    if (m.text && MEDIA_REFERENCE_RE.test(m.text)) return true;
  }
  return false;
}

const some = (lines: string[]): string[] | undefined => (lines.length > 0 ? lines : undefined);

/** The message to the model: what they wrote, and beside it everything the turn found. */
export async function assembleEnvelope(
  turn: Turn,
  pass: Pass,
  gathered: Gathered,
  found: Found,
  /** The reply a follow-up interrupted, how far it answered, and what reached the chat meanwhile. */
  draft: { text: string; throughMs: number; sent: TurnSend[] } | null,
  retryingDraft: boolean,
): Promise<{ baseEnvelope: string; envelope: string }> {
  const { key, first, isGroup, session, guest, callVoice, grokTurn, chippingIn, deps } = turn;
  const { senderLabel, sandboxPath } = turn;
  const { config, contacts, chatDb } = deps;
  const { iter, cleaned, coldStart } = pass;
  const { historyBundle, inboundAttachmentMap, pendingAttachments, linkContext } = gathered;
  const { transcripts, attachmentNotes, replies, inboundImagePaths } = gathered;
  const { recallResult, settledNote, topicsNote, websiteOffer, skillSuggestions } = found;

  // The session we read at entry predates every pass of this turn.
  // A later send can be visible now but cannot predate the follow-up.
  let previousMs = draft ? draft.throughMs : (session?.lastInboundMs ?? null);
  for (const { atMs } of draft?.sent ?? []) {
    if (atMs <= cleaned[0]!.timestampMs) previousMs = Math.max(previousMs ?? 0, atMs);
  }
  // The activating guest turn folds in whatever the sender said BEFORE
  // presenting their key — drained once, clearly labeled as untrusted.
  const bufferedGuest: BufferedMessage[] =
    guest && deps.guests && iter === 0 ? deps.guests.drainBuffered(first.fromHandle) : [];
  const baseEnvelope = buildEnvelope({
    guestNote: bufferedGuest.length > 0 ? guestBufferNote(bufferedGuest) : undefined,
    messages: cleaned,
    // This iteration's writers: a folded follow-up in a group is often
    // someone else, and was labelled as the turn's first sender.
    senderLabel: senderLabelFor(cleaned, contacts),
    lastInboundMs: previousMs,
    isGroup,
    pendingAttachments: pendingAttachments.length,
    participants: isGroup ? groupRoster(key, first.chatGuid, deps) : undefined,
    chatName: isGroup
      ? isSmsSession(key)
        ? (deps.sms?.groupInfo(chatIdFromKey(key))?.friendlyName ?? null)
        : getChatDisplayName(chatDb, first.chatGuid)
      : null,
    contacts: isGroup ? contacts : undefined,
    historyLines: historyBundle.lines,
    historyScope: historyBundle.scope,
    grokNote: grokTurn ? config.grok?.caller_note : undefined,
    chipInExamples: isChipInTurn(cleaned)
      ? chipInExamples(config.paths.data_dir, first.chatGuid, {
          row: cleaned.at(-1)!.rowId,
          ms: cleaned.at(-1)!.timestampMs,
        })
      : undefined,
    invocation: isChipInTurn(cleaned) ? undefined : historyBundle.invocation,
    // On a recovery catch-up turn, replace the routine pile-up nudge with the stronger
    // "you were offline — review like a person, reply once or stay silent" framing.
    catchUpNudge: turn.catchUp
      ? buildDowntimeNudge(turn.catchUp.count, turn.catchUp.downtimeMs)
      : isChipInTurn(cleaned)
        ? undefined
        : historyBundle.catchUpNudge,
    reactionLines: iter === 0 && taskOf(key) === null ? buildReactionLines(key, deps) : [],
    transcripts,
    attachmentNotes,
    attachmentCopies: inboundAttachmentMap,
    replies,
    // Recent sandbox media: only inject when the inbound actually plausibly
    // needs it. Fires when (a) the turn carries a fresh attachment, (b) the
    // user replied to a prior message (parent might be media we want to
    // resurface), or (c) the text mentions media. Otherwise omit — the model
    // can call `list_attachments` if it does need them, and skipping by
    // default keeps the envelope tight.
    recentReceived: turnNeedsRecentMedia(inboundImagePaths, pendingAttachments, replies, cleaned)
      ? listRecentReceived(sandboxPath, 6)
      : [],
    linkContext: linkContext.length > 0 ? linkContext : undefined,
    autoRecallSenderLines: some(recallResult.senderInChatLines),
    autoRecallSenderLabel: isGroup ? senderLabel : undefined,
    autoRecallLines: some(recallResult.recentLines),
    autoRecallDeepLines: some(recallResult.deepLines),
    autoRecallTimeLines: some(recallResult.timeScopedLines),
    autoRecallTimeLabel: recallResult.timeScopeLabel ?? undefined,
    settledNote,
    topicsNote,
    websiteOffer,
    skillSuggestions,
  });
  // Offer at most one capability per turn, and only on the first model
  // iteration: a tool-using turn loops through here several times, and
  // re-picking would spend several chances on one conversation.
  if (iter === 0 && !guest && !chippingIn) {
    turn.heldPage = deps.ideationObserver?.heldPageBlock(key) ?? null;
    turn.pendingOffer = turn.heldPage || websiteOffer ? null : pickOffer(key, offerDeps(turn));
  }
  const offerBlock = turn.heldPage?.block ?? turn.pendingOffer?.block;
  const mirrorBlock = isMirrorSession(key)
    ? (
        await integrationExport<MirrorEnvelopeBlockFn>(
          "mirror",
          "src/context.ts",
          "mirrorEnvelopeBlock",
        )
      )?.(config)
    : null;
  const after = aside(offerBlock, mirrorBlock, callVoice?.envelopeBlock());
  const withBlocks = after ? `${baseEnvelope}\n\n${after}` : baseEnvelope;
  // What this conversation's fresh scheduled jobs sent since its last
  // turn (cron/fresh-notes.ts). Taken once, on the first pass.
  const freshFires = iter === 0 ? freshFireBlock(deps.crons, key) : null;
  // And what happened in the tasks this person has open beside it.
  const taskNews = iter === 0 ? newsOfTasks(deps, key, coldStart) : null;
  const withFreshFires = [aside(freshFires, taskNews), withBlocks].filter(Boolean).join("\n\n");
  const envelope = draft?.text
    ? `${aside(coalesceNote(draft.text, draft.sent))}\n\n${withFreshFires}`
    : retryingDraft
      ? `${aside("[SYSTEM — revision failed before the draft was sent. Reconsider these messages together, applying any corrections. Check completed tool actions and do not repeat them.]")}\n\n${withFreshFires}`
      : withFreshFires;

  return { baseEnvelope, envelope };
}

/**
 * Unified context summary: what's actually going into this turn. One
 * line covers the model invocation so the operator doesn't need to
 * correlate inbound + recall + attachment lines by timestamp.
 *   msgs       — user messages folded into this envelope
 *   env        — envelope size in chars + ~token estimate (chars/4)
 *   recall     — total hits [sender/recent/deep] with embed+search ms
 *   attach     — inline images going to the model (chat-DB attachments
 *                that survived isInlineImageCandidate)
 *   hist       — speaker-tagged history lines in the envelope
 *   replies    — threaded-reply parents resolved into the envelope
 *   links      — link previews prefetched and injected
 *   transcr    — audio transcripts (Apple + Whisper) injected
 *   ↺compact   — a pending compaction summary is being injected
 *   cold-start — first turn of the day for this session (envelope flag)
 *   coalesce#N — coalesce iteration N (mid-turn fold-in)
 */
export function logInbound(
  turn: Turn,
  pass: Pass,
  gathered: Gathered,
  found: Found,
  envelope: string,
): void {
  const { key, senderLabel } = turn;
  const { iter, messages, coldStart } = pass;
  const { historyBundle, pendingAttachments, linkContext, transcripts, replies } = gathered;
  const { inboundImagePaths } = gathered;
  const { recallResult } = found;

  const envTokens = Math.round(envelope.length / 4);
  const { senderInChatLines, recentLines, deepLines, timeScopedLines } = recallResult;
  const recallTotal =
    senderInChatLines.length + recentLines.length + deepLines.length + timeScopedLines.length;
  const recallBits: string[] = [];
  if (timeScopedLines.length) recallBits.push(`${timeScopedLines.length}t`);
  if (senderInChatLines.length) recallBits.push(`${senderInChatLines.length}s`);
  if (recentLines.length) recallBits.push(`${recentLines.length}r`);
  if (deepLines.length) recallBits.push(`${deepLines.length}d`);
  const recallSeg = recallLogSegment(recallResult, recallTotal, recallBits);
  const parts: string[] = [
    `${messages.length}msg${messages.length === 1 ? "" : "s"}`,
    `env=${envelope.length}ch ~${envTokens}tok`,
  ];
  if (recallSeg) parts.push(recallSeg);
  if (inboundImagePaths.length > 0) parts.push(`attach=${inboundImagePaths.length}`);
  if (pendingAttachments.length > 0) parts.push(`pending=${pendingAttachments.length}`);
  if (historyBundle.lines.length > 0) parts.push(`hist=${historyBundle.lines.length}`);
  if (replies.size > 0) parts.push(`replies=${replies.size}`);
  if (linkContext.length > 0) parts.push(`links=${linkContext.length}`);
  if (transcripts.size > 0) parts.push(`transcr=${transcripts.size}`);
  if (coldStart) parts.push("cold-start");
  if (iter > 0) parts.push(`coalesce#${iter}`);
  console.log(`[inbound] ${shortSession(key)} ← ${senderLabel}  ${parts.join("  ")}`);
}

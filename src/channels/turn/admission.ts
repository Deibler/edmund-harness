/** Who gets a turn: asked at the gate, once a voice note has been read, and as the turn begins. */
import type { Config } from "../../config/config.ts";
import {
  type GuestGateContext,
  gateInbound,
  isAssistantMentioned,
} from "../../gating/allowlist.ts";
import { isOwnHandle } from "../../gating/reflection.ts";
import { isGrokAnyInbound } from "../../grok/session.ts";
import { capDeclineText, checkGuestCaps, resolveGuestTurn } from "../../guests/access.ts";
import { looksLikeLeakedScaffolding } from "../../imessage/sanitize.ts";
import type { InboundMessage } from "../../imessage/types.ts";
import { isTranscribableMedia } from "../../media/media-kind.ts";
import type { EchoCache } from "../../sessions/echo-cache.ts";
import { type SessionKey, chatIdFromKey } from "../../sessions/key.ts";
import { localDay } from "../../spend/ledger.ts";
import { shortSession } from "../../util/log.ts";
import { deliverReply } from "../deliver.ts";
import type { Deps } from "../deps.ts";
import type { Admitted } from "./state.ts";

export function shouldAccept(
  msg: InboundMessage,
  config: Config,
  echoes: EchoCache,
  guests?: GuestGateContext,
): boolean {
  // Anything our own address said — outgoing (fromMe) or the incoming echo a
  // self-addressed iMessage produces. The echo is how a misdelivered send used
  // to wake a session in Edmund's own DM that spent real turns dissecting its
  // own debris. No message from our own handle is ever a conversation opener.
  if (isOwnHandle(msg.fromHandle, config.self.handles)) return false;
  if (msg.fromMe && isOwnHandle(msg.chatIdentifier, config.self.handles)) return false;
  if (echoes.isEcho(msg.text, msg.msgGuid)) return false;
  if (looksLikeLeakedScaffolding(msg.text)) {
    console.warn(`[gate] leaked scaffolding in rowId=${msg.rowId}, dropping`);
    return false;
  }
  const gate = gateInbound(msg, config, guests);
  if (gate.allow) return true;
  if (gate.reason === "not-mentioned") {
    // Check Apple's on-device transcript (voice notes) right here — no extra I/O.
    const transcriptCorpus = Object.values(msg.attachmentTranscripts).join("\n");
    if (transcriptCorpus && isAssistantMentioned(transcriptCorpus, config.identity.names)) {
      return true;
    }
    // Audio or video without Apple transcript — the mention may be spoken.
    // Defer to the post-transcription re-gate in handleBatch.
    if (msg.attachments.some(isTranscribableMedia) && !transcriptCorpus) {
      return true;
    }
  }
  if (process.env.DEBUG) {
    console.log(`[gate] skip rowId=${msg.rowId} chat=${msg.chatGuid} reason=${gate.reason}`);
  }
  return false;
}

/**
 * The group re-gate after transcription. A turn goes ahead when the name is in
 * any message's text or voice transcript, or when a message was let in
 * without it because the address check judged it to be for the assistant.
 * A voice note that could not be transcribed may have said the name, so it
 * goes ahead too and the model decides: dropping it silently missed anyone
 * who said "Edmund, ..." out loud while transcription was down.
 */
export function passesGroupRegate(
  messages: InboundMessage[],
  transcripts: Iterable<string>,
  names: string[],
  untranscribed = 0,
): boolean {
  if (messages.some((m) => m.unnamedWake || m.chipIn)) return true;
  // A Grok connector message (a Bot's report, woken into the group it was asked
  // from) is the system waking Edmund, not a person who might not mean him.
  if (messages.some(isGrokAnyInbound)) return true;
  if (untranscribed > 0) return true;
  return isAssistantMentioned([...messages.map((m) => m.text), ...transcripts].join("\n"), names);
}

/**
 * Guest-access tier, re-resolved at turn time (not just at the gate) so a
 * campaign that expired — or a kill switch flipped — while this message
 * was in flight still ends replies. `guest` is null for the operator tier;
 * "blocked" drops the turn silently (the plan's "expiry stops replies").
 *
 * Null when this turn is not to be answered.
 */
export async function admitGuest(
  key: SessionKey,
  batch: InboundMessage[],
  turn: { mirrorTurn: boolean; senderLabel: string },
  deps: Deps,
): Promise<Admitted | null> {
  const { config, echoes } = deps;
  const { mirrorTurn, senderLabel } = turn;
  const first = batch[0]!;
  const isGroup = first.isGroup;

  const guestTurn =
    !isGroup && !mirrorTurn && deps.guests && first.fromHandle
      ? resolveGuestTurn(first.fromHandle, config, deps.guests)
      : { kind: "operator" as const };
  if (guestTurn.kind === "blocked") {
    console.log(
      `[guest] ${shortSession(key)} dropped — tier revoked (campaign expired or guest access off)`,
    );
    return null;
  }
  const guest = guestTurn.kind === "guest" ? guestTurn : null;
  if (guest && deps.guests) {
    const verdict = checkGuestCaps({
      handle: first.fromHandle,
      campaign: guest.campaign,
      store: deps.guests,
      dataDir: config.paths.data_dir,
    });
    if (!verdict.ok) {
      // One polite decline per cap scope, then silence — and one operator
      // alert so Alex knows a guest ran into the wall.
      if (deps.guests.capNoticeOnce(verdict.scope)) {
        await deliverReply(
          {
            to: chatIdFromKey(key),
            isGroup: false,
            text: capDeclineText(verdict.cap),
            // Pinned for the same reason every other send is.
            chatGuid: first.chatGuid,
          },
          config,
          echoes,
        );
        await deps.alert.notify({
          category: "guest cap hit",
          error: `${verdict.cap} cap for ${senderLabel}: ${verdict.detail}`,
          context: { session: key },
        });
      }
      console.log(`[guest] ${shortSession(key)} capped (${verdict.cap}): ${verdict.detail}`);
      return null;
    }
    // Every processed guest inbound counts against the rolling rate window
    // and the campaign's daily ceiling. Stamped with processing time, not
    // message time — a replayed backlog must not dodge the window.
    const processedAt = Date.now();
    for (const message of batch) {
      // The first pass already counted the original batch. Parked
      // follow-ups have not passed this point yet.
      if (message.retryingDraft === "original") continue;
      deps.guests.recordGuestMessage(
        first.fromHandle,
        guest.campaign?.key ?? null,
        localDay(processedAt),
        processedAt,
      );
    }
  }
  return { guest };
}

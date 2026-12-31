import type { GrokCaller } from "../grok/caller.ts";

export type InboundMessage = {
  /** The source already decided the person finished, so there is nothing to
   *  wait for (a spoken turn a microphone ended). */
  endpointed?: boolean;
  rowId: number;
  /** message GUID — stable across devices, used for echo cache + reply_to */
  msgGuid: string;
  /** chat.db chat_identifier — phone/email for DMs, "chat<id>" for groups */
  chatIdentifier: string;
  /** stable chat GUID — our session anchor */
  chatGuid: string;
  /** true if group chat */
  isGroup: boolean;
  /** sender handle (phone or Apple ID) */
  fromHandle: string;
  /** true if WE sent it (our own outbound — must be ignored) */
  fromMe: boolean;
  /** the message text, normalized */
  text: string;
  /** Apple-epoch nanoseconds converted to unix ms */
  timestampMs: number;
  /** attachment file paths (absolute) */
  attachments: string[];
  /** Apple's on-device transcript for audio attachments, keyed by file path. */
  attachmentTranscripts: Record<string, string>;
  /** service — "iMessage" or "SMS" */
  service: string;
  /** If this is a threaded reply or quote, the parent message's GUID. */
  replyToGuid: string | null;
  /** The task or topic a website message was written from (src/webchat/). */
  about?: { kind: "agent" | "job" | "topic" | "task"; id: string; title: string } | null;
  /** Set when a group message that doesn't name the assistant was let in
   *  because the decision models judged it to be for him (see gating/address-check.ts). */
  unnamedWake?: UnnamedWake;
  /** Set when nobody spoke to the assistant at all and the moment looked right
   *  for joining in (src/gating/chip-in.ts). Never written down with a parked
   *  message: a restart drops it, since a remark that comes late is worse than
   *  none. */
  chipIn?: { kind: ChipInKind | null };
  /** One in-process recovery of an unsent draft and its follow-ups. */
  retryingDraft?: "original" | "follow-up";
  /** Set on a Grok connector request: who called, as the key they presented
   *  proves (src/grok/caller.ts). Absent on a text and on a request queued
   *  before callers were tracked, which renders as before. */
  grokCaller?: GrokCaller;
};

/** What is going on in a group he might join in on. */
export type ChipInKind = "banter" | "plans" | "asking" | "sharing" | "private";

/** A turn nobody asked for: every message in it was let in to chip in on. One
 *  that names him, or is for him, makes it an ordinary turn again. */
export function isChipInTurn(messages: Pick<InboundMessage, "chipIn">[]): boolean {
  return messages.length > 0 && messages.every((m) => m.chipIn);
}

/** Why an un-named group message was let in, and the models' probabilities, averaged. */
export type UnnamedWake = {
  reason: "reply-to-assistant" | "after-assistant" | "name-like" | "answers-question";
  /** P(the message is said to the assistant). */
  addressed: number;
  /** P(the sender wants the assistant to reply or act). */
  wantsReply: number;
  /** For a message soon after he spoke: its place in the run of wakes since
   *  someone last named him or swipe-replied to him (1 = the first). */
  streak?: number;
};

/** Hydrated parent-of-reply context: the message that a new inbound replies to. */
export type ReplyContext = {
  msgGuid: string;
  text: string;
  fromHandle: string;
  fromMe: boolean;
  timestampMs: number;
  /** Original chat.db attachment paths (may be volatile). */
  attachments: string[];
};

export type SendResult = { ok: true } | { ok: false; error: string };

/** One message of a conversation, as the model is shown it. */
export type HistoryLine = {
  /** Stable transport ID where a recorded transcript can be attached. */
  msgGuid?: string;
  rowId: number;
  timestampMs: number;
  fromHandle: string;
  fromMe: boolean;
  text: string;
  /** A reaction (like/laugh/question/dislike) rather than a written message. */
  isTapback: boolean;
  /** True when the reaction was aimed at one of OUR messages. */
  tapbackTargetIsMe: boolean;
  /** Handle of whoever wrote the message the reaction was aimed at. */
  tapbackTargetHandle: string;
};

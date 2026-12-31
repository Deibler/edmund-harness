import type { Offer, OfferDeps } from "../../announce/offer.ts";
import type { GrokTurn } from "../../grok/session.ts";
import type { GuestTurn } from "../../guests/access.ts";
import type { InboundMessage } from "../../imessage/types.ts";
import type { VoiceBinding } from "../../sessions/call-binding.ts";
import type { SessionKey } from "../../sessions/key.ts";
import type { SessionRecord } from "../../sessions/store.ts";
import type { WebTurn } from "../../webchat/session.ts";
import type { Deps } from "../deps.ts";

/** Marks a single coalesced turn produced on recovery after the daemon was down: it carries the
 *  missed-message count and the downtime, so the model is told it was offline and replies once
 *  (or stays silent) instead of answering each missed message. */
export type CatchUp = { count: number; downtimeMs: number };

/** A guest's turn that may go ahead; null for the operator tier. */
export type Admitted = { guest: Extract<GuestTurn, { kind: "guest" }> | null };

/**
 * One turn of a conversation, from the messages that started it to its reply.
 * Each part of the turn is handed this. The last group is all that changes
 * while the turn runs.
 */
export type Turn = {
  readonly key: SessionKey;
  /** This turn's own id, for the log, the mirror and a call. */
  readonly id: string;
  readonly batch: InboundMessage[];
  readonly first: InboundMessage;
  readonly isGroup: boolean;
  readonly deps: Deps;
  readonly catchUp: CatchUp | undefined;
  /** The conversation's row as the turn found it. */
  readonly session: SessionRecord | null;
  readonly senderLabel: string;
  readonly sandboxPath: string;
  readonly guest: Admitted["guest"];
  readonly mirrorTurn: boolean;
  /** A conversation on a call speaks its replies. Latched once, like
   *  mirrorTurn: a call that ends mid-turn makes the binding answer
   *  "unavailable", and the reply goes out as a text instead. */
  readonly callVoice: VoiceBinding | null;
  /** Grok connector requests ride in this session beside ordinary texts, so what
   *  to do with a reply is decided from THIS batch, never from the session:
   *  `grokTurn` names the requests that may be waiting on the line, and says
   *  whether a real iMessage is owed the reply as well. A parked text folded into
   *  a later pass of the turn flips that (see the fold in turn.ts). Undefined for a
   *  turn of ordinary texts, which is then delivered exactly as it always was. */
  readonly grokTurn: GrokTurn | undefined;
  /** Nobody asked for this turn, so nobody is owed anything by it: no typing
   *  bubble that then goes away, no feature offered, no second try when it fails. */
  readonly chippingIn: boolean;

  /** The model's thread, which a run can replace. */
  claudeSessionId: string | null;
  /** Website messages ride here too, and where the reply goes is decided the
   *  same way: from what this turn answers, which a parked text can change. */
  webTurn: WebTurn | undefined;
  /** A capability this person might want to hear about, if any. Chosen once
   *  per turn at envelope-build time and confirmed at the single outbound
   *  choke point — every reply path funnels through sendDeliver (delivery.ts), so
   *  there is exactly one place that can observe whether it was mentioned. */
  pendingOffer: Offer | null;
  /** A page Edmund made this person, waiting for a natural moment to give it
   *  (src/ideation/settle.ts). It takes the turn's one offer slot, and is
   *  dropped once a reply carries its link so a folded-in follow-up in the
   *  same turn is not offered it again. */
  heldPage: { id: string; block: string } | null;
};

/** One run of the model within a turn. A follow-up that arrives meanwhile makes another. */
export type Pass = {
  readonly iter: number;
  readonly messages: InboundMessage[];
  /** The same messages as the model reads them. An attachment that never arrived is taken out. */
  readonly cleaned: InboundMessage[];
  readonly coldStart: boolean;
};

/** Shared deps for the announcement path. `guest` is non-null only for a
 *  keyed-guest turn, and guests are never eligible — they are here on a
 *  campaign key with a reduced tool surface, so pitching them capabilities
 *  they cannot reach would be a worse experience, not a better one. */
export function offerDeps({ guest, deps }: Turn): OfferDeps {
  const { config, chatDb, contacts } = deps;
  return {
    config,
    dataDir: config.paths.data_dir,
    chatDb,
    contacts,
    guestTier: guest ? "guest" : null,
    sms: deps.sms?.engagement,
  };
}

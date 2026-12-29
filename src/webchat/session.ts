import type { InboundMessage } from "../imessage/types.ts";

/**
 * How a message written on the website is recognised inside the pipeline.
 *
 * The website is another way into the same conversation, not another
 * conversation: a message typed there is one more inbound in the person's own
 * iMessage DM session, with one memory. What makes it different travels on the
 * message itself, as it does for a Grok request or a call (`grok/session.ts`,
 * `sessions/call-binding.ts`): the `service` tag below, and a negative row id.
 */

/** The `service` a website message carries. The pending queue preserves it,
 *  so a parked or replayed message is still known for what it is. */
export const WEB_SERVICE = "Web";

export function isWebInbound(msg: { service: string }): boolean {
  return msg.service === WEB_SERVICE;
}

let sequence = 0;

/**
 * Row ids for website messages are negative, for the reason `grokRowId` gives:
 * chat.db's are positive, and the ack cursor clears `row_id <= max(batch)`.
 */
export function webRowId(nowMs = Date.now()): number {
  sequence = (sequence + 1) % 1000;
  return -(nowMs * 1000 + sequence);
}

/**
 * The website messages a turn answers. Decided from the turn's own batch,
 * never from the session, which carries ordinary texts too.
 */
export type WebTurn = {
  readonly msgGuids: readonly string[];
  /** The turn also answers a text. The reply then goes to Messages, where the
   *  person who texted is waiting; the website shows that thread as well. */
  readonly alsoText: boolean;
};

type Tagged = Pick<InboundMessage, "msgGuid" | "service">;

/** The turn's website messages after `more` joined it; undefined when there are none. */
export function joinWebTurn(
  turn: WebTurn | undefined,
  more: readonly Tagged[],
  /** The turn already holds messages that came from elsewhere. */
  hasOthers: boolean,
): WebTurn | undefined {
  const web = more.filter(isWebInbound).map((m) => m.msgGuid);
  if (!turn && web.length === 0) return undefined;
  return {
    msgGuids: [...(turn?.msgGuids ?? []), ...web],
    alsoText: (turn?.alsoText ?? hasOthers) || web.length < more.length,
  };
}

export function webTurnOf(batch: readonly Tagged[]): WebTurn | undefined {
  return joinWebTurn(undefined, batch, false);
}

/** True when the reply belongs on the website and nowhere else. */
export function repliesOnWebsite(turn: WebTurn | undefined): boolean {
  return turn !== undefined && !turn.alsoText;
}

/** The part of a chat guid that names the conversation: chat.db spells the
 *  same DM `any;-;+1555…` and `iMessage;-;+1555…`. */
export function chatIdOfGuid(chatGuid: string): string {
  return chatGuid.slice(chatGuid.lastIndexOf(";") + 1);
}

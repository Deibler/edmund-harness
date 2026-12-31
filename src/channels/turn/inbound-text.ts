/** What a turn reads of the messages it is about. */
import { stripMention } from "../../gating/allowlist.ts";
import { sanitizeInbound } from "../../imessage/sanitize.ts";
import type { InboundMessage } from "../../imessage/types.ts";
import type { ContactBook } from "../../sessions/contacts.ts";

/** Who wrote these messages, for the envelope's From line. */
export function senderLabelFor(
  messages: InboundMessage[],
  contacts: Pick<ContactBook, "label">,
): string {
  const labels = messages.map(
    (m) => contacts.label(m.fromHandle) ?? m.fromHandle ?? m.chatIdentifier,
  );
  return [...new Set(labels)].join(", ");
}

/** What a turn reads of its messages: no mention of the assistant's own name in
 *  a group, nothing that could pass for the harness's own markup. */
export function cleanInbound(
  messages: readonly InboundMessage[],
  isGroup: boolean,
  names: readonly string[],
): InboundMessage[] {
  return messages.map((m) => ({
    ...m,
    text: sanitizeInbound(isGroup ? stripMention(m.text, [...names]) : m.text),
  }));
}

/** The text a turn on these messages will look up, as far as it is known
 *  before the turn: a recording nobody has transcribed yet is not in it. */
export function queryTextAhead(
  messages: readonly InboundMessage[],
  names: readonly string[],
): string {
  const isGroup = messages[0]?.isGroup ?? false;
  return inboundQueryText(cleanInbound(messages, isGroup, names), new Map());
}

/** Use the same caption and one transcript per attachment across all lookups. */
export function inboundQueryText(
  messages: Pick<InboundMessage, "text" | "attachments" | "attachmentTranscripts">[],
  generated: ReadonlyMap<string, string>,
): string {
  return messages
    .flatMap((m) => [
      m.text,
      ...m.attachments.map((p) => m.attachmentTranscripts[p] || generated.get(p)),
    ])
    .filter(Boolean)
    .join(" ")
    .trim();
}

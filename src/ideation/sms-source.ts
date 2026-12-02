import type { HistoryLine } from "../imessage/history.ts";
import { type SessionKey, chatIdFromKey, isGroupSession, isSmsSession } from "../sessions/key.ts";
import type { SmsStore } from "../sms/store.ts";
import { easternDate } from "../util/clock.ts";
import type { RecurrenceCheck, RecurrenceRule, Rejection } from "./recurrence.ts";
import type { IdeationStore } from "./store.ts";

/**
 * The text-message line as a place the ideator can read.
 *
 * Everything the ideator knows about a conversation it read from chat.db:
 * the month of transcript it studies, the rows a thread cites as evidence,
 * whether a page's link was sent, whether the person wrote back. A
 * conversation on the SMS line has none of that in chat.db, so each of the
 * four has its counterpart here, over the line's own transcript. A row is
 * cited by its `sms_messages.id`, as a chat.db row is by its ROWID.
 */

/** The subset of the store this needs; a test can hand in a small fake. */
export type SmsSource = Pick<SmsStore, "threadRange" | "threadRow" | "firstInboundAfter">;

/** The conversation id behind a one-to-one SMS session, or null for anything else. */
export function smsConversationOf(sessionKey: SessionKey | string): string | null {
  return isSmsSession(sessionKey) && !isGroupSession(sessionKey) ? chatIdFromKey(sessionKey) : null;
}

/** The conversation between two times, in the shape the transcript builder takes. */
export function smsLines(
  sms: SmsSource,
  conversation: string,
  sinceMs: number,
  untilMs: number,
): HistoryLine[] {
  return sms.threadRange(conversation, sinceMs, untilMs).map((r) => ({
    rowId: r.id,
    timestampMs: r.atMs,
    fromHandle: r.fromHandle,
    fromMe: r.fromMe,
    text: r.body,
    isTapback: false,
    tapbackTargetIsMe: false,
    tapbackTargetHandle: "",
  }));
}

/**
 * verifyRecurrence for the SMS line: the cited rows must exist, be in this
 * conversation, be the person's own words, and fall inside the window.
 */
export function verifySmsRecurrence(
  sms: SmsSource,
  conversation: string,
  rowIds: number[],
  rule: RecurrenceRule,
): RecurrenceCheck {
  const ids = [...new Set(rowIds.filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (ids.length === 0) return { ok: false, days: [], accepted: [], rejected: [] };
  const sinceMs = rule.nowMs - rule.windowDays * 86_400_000;
  const accepted: number[] = [];
  const rejected: Rejection[] = [];
  const days = new Set<string>();
  for (const id of ids) {
    const r = sms.threadRow(id);
    if (!r) {
      rejected.push({ rowId: id, why: "not found" });
    } else if (r.conversation !== conversation) {
      rejected.push({ rowId: id, why: "other chat" });
    } else if (r.fromMe) {
      rejected.push({ rowId: id, why: "from Edmund" });
    } else if (r.atMs < sinceMs || r.atMs > rule.nowMs) {
      rejected.push({ rowId: id, why: "outside window" });
    } else {
      accepted.push(id);
      days.add(easternDate(new Date(r.atMs)));
    }
  }
  const sorted = [...days].sort();
  return { ok: sorted.length >= rule.minDays, days: sorted, accepted, rejected };
}

/**
 * sweepDeliveries for the SMS line: a page is delivered once one of the
 * assistant's own texts in that conversation, sent after the page was
 * announced to it, carries the page's address.
 */
export function sweepSmsDeliveries(
  store: IdeationStore,
  sms: SmsSource,
  sessionKey: string,
  conversation: string,
): number {
  const waiting = store.listUndelivered().filter((i) => i.sessionKey === sessionKey);
  if (waiting.length === 0) return 0;
  const since = Math.min(...waiting.map((i) => i.announcedMs ?? Number.MAX_SAFE_INTEGER));
  const sent = sms
    .threadRange(conversation, since, Number.MAX_SAFE_INTEGER)
    .filter((r) => r.fromMe);
  let found = 0;
  for (const i of waiting) {
    const hit = sent.find((r) => r.atMs >= (i.announcedMs ?? 0) && r.body.includes(`/i/${i.id}`));
    if (hit) {
      store.markDelivered(i.id, hit.atMs);
      found++;
    }
  }
  return found;
}

/** Did they write in this conversation between the two times? */
export function smsRepliedBetween(
  sms: SmsSource,
  conversation: string,
  fromMs: number,
  toMs: number,
): boolean {
  const first = sms.firstInboundAfter(conversation, fromMs);
  return first !== null && first <= toMs;
}

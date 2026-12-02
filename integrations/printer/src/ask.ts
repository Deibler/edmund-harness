import {
  chatIdFromKey,
  isDmSession,
  isGroupSession,
  isSmsSession,
  normalizeHandle,
} from "../../../src/sessions/key.ts";
import { smsChatGuidFor } from "../../../src/sms/session.ts";
import type { ApprovalAction, JobStatus } from "./store.ts";

/**
 * Where an approver can be asked, and which conversation may ask.
 *
 * An ask is answered where it is asked: the yes is read from that chat's
 * own record. So an ask can go into a group only when an approver is in it,
 * and a print can be asked for from a conversation other than the one that
 * made it only when an approver is in that conversation too. Both are
 * decided here, from who the line's own record says is in the conversation.
 */

/** Who is in a group, from the record of the line it is on. */
export type Membership = {
  /** A Messages group's participants, by chat guid (chat.db). */
  imessageGroup: (chatGuid: string) => string[];
  /** A group text's participants, by conversation id (the SMS store). */
  smsGroup: (conversationId: string) => string[];
};

/**
 * The approver who is in this conversation, or null. It is their own chat
 * with Edmund on either line, or a group on either line with an approver
 * among its members. Anything else (a sub-agent, the mirror) has nobody in
 * it who can be asked.
 */
export function approverIn(
  sessionKey: string,
  approvers: string[],
  members: Membership,
): string | null {
  const allowed = approvers.map(normalizeHandle).filter(Boolean);
  const id = chatIdFromKey(sessionKey);
  if (isGroupSession(sessionKey)) {
    const inRoom = (
      isSmsSession(sessionKey) ? members.smsGroup(id) : members.imessageGroup(id)
    ).map(normalizeHandle);
    return allowed.find((a) => inRoom.includes(a)) ?? null;
  }
  if (isDmSession(sessionKey) || sessionKey.startsWith("sms:dm:")) {
    const who = normalizeHandle(id);
    return allowed.includes(who) ? who : null;
  }
  return null;
}

/**
 * Where an ask made from a group goes when an approver is in it: into that
 * group, on the group's own line. Null when there is no such group, and the
 * ask goes to a DM in Messages instead. The chat guid is what the answer is
 * later read by, so a group text's must be one of the text line's.
 */
export function groupAsk(
  sessionKey: string,
  approverHere: string | null,
): { chatGuid: string; to: string; bySms: boolean } | null {
  if (!isGroupSession(sessionKey) || !approverHere) return null;
  const id = chatIdFromKey(sessionKey);
  const bySms = isSmsSession(sessionKey);
  return { chatGuid: bySms ? smsChatGuidFor(id) : id, to: id, bySms };
}

/** A print that has not started can still change hands. */
const NOT_STARTED: JobStatus[] = ["draft", "awaiting_approval", "approved", "declined"];

/**
 * Whether a print made in another conversation may be asked for from this
 * one. Only its go-ahead, only before it has started, and only where an
 * approver is in the conversation, so the ask and the yes both happen in
 * front of them. Asking brings the print here: this conversation starts it
 * and hears how it ends, and asks made for it elsewhere stop counting.
 */
export function mayTakeJob(a: {
  action: ApprovalAction;
  jobStatus: JobStatus;
  approverHere: string | null;
}): boolean {
  return a.action === "start" && a.approverHere !== null && NOT_STARTED.includes(a.jobStatus);
}

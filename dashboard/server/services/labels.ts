/**
 * Best-effort session-key → pretty label. Uses the harness's ContactBook for
 * display names and falls back to the raw handle or chat name when the name
 * isn't known.
 *
 * Both lines are named here. A conversation on the text-message line is not
 * in chat.db, and until 2026-12-02 everything on every page that asked for a
 * label asked chat.db alone: an SMS group was "Group CH0123456789…" with no
 * members, and a person known only by a name learned in conversation was a
 * bare number.
 */

import type { ChatDb } from "../../../src/imessage/db.ts";
import { getChatDisplayName, getGroupParticipants } from "../../../src/imessage/participants.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import { chatIdFromKey, isGroupSession, isSmsSession } from "../../../src/sessions/key.ts";
import type { SmsStore } from "../../../src/sms/store.ts";

export type LabelDeps = { contacts: ContactBook; chatDb?: ChatDb };

/** What the routes cannot each be handed without touching all eleven of them. */
type LabelExtras = {
  /** The text-message line's rooms; null when the line is off. */
  sms: Pick<SmsStore, "groupInfo"> | null;
  /** A name the assistant was told for a number nobody saved. */
  learnedName: (handle: string) => string | null;
};

let extras: LabelExtras = { sms: null, learnedName: () => null };

/** Set once at boot (main.ts), and by a test that wants SMS labels. */
export function configureLabels(next: Partial<LabelExtras>): void {
  extras = { ...extras, ...next };
}

export type SessionChannel = "imessage" | "sms" | "other";

export function sessionChannel(sessionKey: string): SessionChannel {
  if (isSmsSession(sessionKey)) return "sms";
  return sessionKey.startsWith("imessage:") ? "imessage" : "other";
}

/** A person's name: the operator's books, then a learned name, then the handle. */
export function personLabel(handle: string, contacts: ContactBook): string {
  return contacts.displayName(handle) ?? extras.learnedName(contacts.canon(handle)) ?? handle;
}

/** Who is in a group, by handle, on either line. Empty for a DM. */
function sessionMemberHandles(sessionKey: string, deps: LabelDeps): string[] {
  if (!isGroupSession(sessionKey)) return [];
  const id = chatIdFromKey(sessionKey);
  if (isSmsSession(sessionKey)) return extras.sms?.groupInfo(id)?.participants ?? [];
  if (!deps.chatDb) return [];
  try {
    return getGroupParticipants(deps.chatDb, id);
  } catch {
    return [];
  }
}

/** Who is in a group, by name. */
export function sessionMembers(sessionKey: string, deps: LabelDeps): string[] {
  return sessionMemberHandles(sessionKey, deps).map((h) => personLabel(h, deps.contacts));
}

/** Marks a conversation on the text-message line: the same person can have one on each. */
const SMS_MARK = " · SMS";

export function sessionLabel(sessionKey: string, deps: LabelDeps): string {
  const sms = isSmsSession(sessionKey);
  const mark = sms ? SMS_MARK : "";
  if (isGroupSession(sessionKey)) {
    const id = chatIdFromKey(sessionKey);
    const chatName = sms
      ? (extras.sms?.groupInfo(id)?.friendlyName ?? null)
      : deps.chatDb
        ? getChatDisplayName(deps.chatDb, id)
        : null;
    if (chatName) return `${chatName}${mark}`;
    // Unnamed group → member names beat an opaque id every time.
    const members = sessionMembers(sessionKey, deps);
    if (members.length > 0) {
      const shown = members.slice(0, 3).join(", ");
      return `${members.length > 3 ? `${shown} +${members.length - 3}` : shown}${mark}`;
    }
    return sms ? `Group text${mark}` : `Group ${id.slice(0, 12)}…`;
  }
  return `${personLabel(chatIdFromKey(sessionKey), deps.contacts)}${mark}`;
}

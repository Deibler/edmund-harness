import { parseAudienceEntry } from "../config/audiences.ts";
import type { Config } from "../config/config.ts";
import { ContactBook } from "../sessions/contacts.ts";
import {
  type SessionKey,
  chatIdFromKey,
  isDmSession,
  isGrokSession,
  isGroupSession,
  isMirrorSession,
  profileIdFromKey,
} from "../sessions/key.ts";
import { operatorHandles } from "./policy.ts";

/**
 * Whether a conversation belongs to an audience: the one answer to "is this
 * for them" (`[audiences]`, src/config/audiences.ts).
 *
 *  - A person is matched by handle, never by name, and any handle listed for
 *    them under [[contacts]] counts as the same person.
 *  - A group is in when it is listed itself, or when EVERYONE in it is. One
 *    person who is not listed keeps the whole group out, and someone joining
 *    later takes it out again: what a group is told, all of it is told.
 *  - An empty audience, an audience nobody defined, a group whose members
 *    cannot be read and a session that is none of these admit nobody.
 *
 * Guests are the caller's to refuse, before asking: "everyone" means everyone
 * the assistant knows, and a guest is by definition someone it does not.
 */
export type GroupMembers = (chatGuid: string) => string[] | null;

export function inAudience(
  config: Config,
  audience: readonly string[],
  key: SessionKey,
  groupMembers: GroupMembers,
): boolean {
  const group = isGroupSession(key);
  const mirror = isMirrorSession(key);
  const person = isDmSession(key) || isGrokSession(key) || key.startsWith("sms:dm:");
  if (!group && !mirror && !person) return false;

  const book = new ContactBook(config.contacts ?? []);
  const words = new Set<string>();
  const groups = new Set<string>();
  const people = new Set<string>();
  const add = (raw: string, named: boolean) => {
    const entry = parseAudienceEntry(raw);
    if (entry?.kind === "word") words.add(entry.word);
    else if (entry?.kind === "group") groups.add(entry.chatGuid);
    else if (entry?.kind === "handle") people.add(book.canon(entry.handle));
    else if (entry?.kind === "name" && !named)
      for (const member of config.audiences?.[entry.name] ?? []) add(member, true);
  };
  for (const raw of audience) add(raw, false);
  if (words.has("operator")) for (const h of operatorHandles(config)) people.add(book.canon(h));

  if (words.has("everyone")) return true;
  if (mirror) return words.has("mirror");
  if (person) return people.has(book.canon(chatIdFromKey(key)));
  const chatGuid = profileIdFromKey(key);
  if (groups.has(chatGuid)) return true;
  if (people.size === 0) return false;
  const members = groupMembers(chatGuid) ?? [];
  return members.length > 0 && members.every((handle) => people.has(book.canon(handle)));
}

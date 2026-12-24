import { type SessionKey, chatIdFromKey } from "../../../src/sessions/key.ts";
import { chatsOfPerson } from "../../../src/sessions/session-scope.ts";
import { personLabel } from "../services/labels.ts";
import type { ChatDeps } from "./deps.ts";

/**
 * The one conversation a person has on the site: theirs with Edmund. Group
 * chats stay in Messages. It is always worked out from who is signed in, so
 * there is no conversation to name in a request and none to guess.
 */
export type Conversation = { sessionKey: SessionKey; chatGuids: string[] };

export function conversationOf(deps: ChatDeps, sessionKey: string): Conversation {
  const key = sessionKey as SessionKey;
  return { sessionKey: key, chatGuids: chatsOfPerson(key, deps.chatDb, deps.contacts) };
}

export function personName(deps: ChatDeps, sessionKey: string): string {
  return personLabel(chatIdFromKey(sessionKey as SessionKey), deps.contacts);
}

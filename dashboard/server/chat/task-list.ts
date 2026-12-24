import { type SessionKey, taskKey } from "../../../src/sessions/key.ts";
import type { TaskStore } from "../../../src/webchat/tasks.ts";
import type { Conversation } from "./conversation.ts";
import type { Task } from "./types.ts";

const SHOWN = 100;
/** Of the last thing said, enough for a line of a list. */
const LINE = 240;

/** The windows someone has opened with Edmund, the latest talked in first. */
export function tasksOf(tasks: TaskStore, sessionKey: string): Task[] {
  return tasks.list(sessionKey, SHOWN).map(({ id, title, last, seenMs, closedMs }) => ({
    id,
    title,
    last: {
      atMs: last.atMs,
      from: last.fromMe ? "edmund" : "you",
      text: last.body.slice(0, LINE),
    },
    unread: last.fromMe && last.atMs > seenMs,
    closed: closedMs !== null,
  }));
}

/** A task, read the way the conversation is. None of it is in Messages. */
export const taskConversation = (sessionKey: string, id: string): Conversation => ({
  sessionKey: taskKey(sessionKey as SessionKey, id),
  chatGuids: [],
});

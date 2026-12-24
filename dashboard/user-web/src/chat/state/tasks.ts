import type { ChatMessage, ChatPage, Task } from "@api/chat/types";
import { type ApiError, get, post } from "./api";
import { write } from "./draft";
import { place } from "./place";
import { session, threadOf, updateThread, useSession } from "./session";
import { withLatestPage, withMessages } from "./thread";

/**
 * The windows people open for one thing. What is said in one is read from the
 * server when it is first opened, and the live line keeps it up after that.
 */

/** Nothing has been said in it, and the server knows of nothing. */
function isBlank(id: string | null): id is string {
  if (!id) return false;
  const { read, messages, pending } = threadOf(session.get(), id);
  return read && messages.length + pending.length === 0;
}

let latest: string | null = null;

/** An empty window. It becomes a task with the first message, and until then there is one of them. */
export function newTask(): void {
  const { page, id } = place.get();
  const kept = [page === "task" ? id : null, latest].find(isBlank);
  latest = kept ?? crypto.randomUUID();
  updateThread(latest, (t) => ({ ...t, read: true }));
  write({ task: latest });
}

export const useTask = (id: string): Task | undefined =>
  useSession((s) => s.tasks.find((t) => t.id === id));

/** What is being read now, with what was said in it since it was asked for. */
const reading = new Map<string, ChatMessage[]>();

export async function readTask(id: string): Promise<void> {
  if (threadOf(session.get(), id).read || reading.has(id)) return;
  const since: ChatMessage[] = [];
  reading.set(id, since);
  // Signed out meanwhile: it was read for somebody else.
  const isMine = () => reading.get(id) === since;
  try {
    const page = await get<ChatPage>(`/tasks/${id}/messages`);
    if (isMine()) updateThread(id, (t) => withMessages(withLatestPage(t, page), since));
  } catch (err) {
    const nothingYet = (err as ApiError).status === 404;
    if (nothingYet && isMine()) updateThread(id, (t) => ({ ...t, read: true }));
  } finally {
    if (isMine()) reading.delete(id);
  }
}
session.subscribe(() => session.get().phase === "signed-out" && reading.clear());

/** Something was said in a task, whether or not it is open here. */
export function saidInTask(id: string, messages: ChatMessage[]): void {
  reading.get(id)?.push(...messages);
  if (threadOf(session.get(), id).read) updateThread(id, (t) => withMessages(t, messages));
}

/** The line was down: what was said meanwhile is read again, of an open task now and of others when they are. */
export function readTasksAgain(): void {
  for (const id of Object.keys(session.get().inTasks)) {
    updateThread(id, (t) => (t.read ? { ...t, read: false } : t));
  }
  const { page, id } = place.get();
  if (page === "task" && id) void readTask(id);
}

const change = (id: string, to: Partial<Task>) =>
  session.set(({ tasks }) => ({ tasks: tasks.map((t) => (t.id === id ? { ...t, ...to } : t)) }));

/** They are looking at it. */
export function seeTask(id: string): void {
  change(id, { unread: false });
  void post(`/tasks/${id}`, { seen: true }).catch(() => {});
}

import type { About, ChatPage } from "@api/chat/types";
import { type ApiError, get, post } from "./api";
import { session, signedOut, threadOf, updateThread } from "./session";
import { type Pending, withOlderPage, withPending } from "./thread";

/** What a person can do in a conversation. */

const settle = ({ clientId, task }: Pending, change: Partial<Pending>) =>
  updateThread(task, (t) =>
    withPending(t, (all) => all.map((p) => (p.clientId === clientId ? { ...p, ...change } : p))),
  );

async function deliver(message: Pending): Promise<void> {
  const { clientId, text, about, task } = message;
  const files = message.files.map((f) => f.id);
  settle(message, { state: "sending", error: null });
  try {
    // The id makes a repeat harmless: the server knows it has seen this one.
    await post("/messages", { id: clientId, task, text, files, about });
  } catch (err) {
    const { status, message: error } = err as ApiError;
    const later = status === 0 || status === 503;
    settle(message, { state: later ? "waiting" : "failed", error });
  }
}

type Written = { text: string; files: Pending["files"]; about: About | null };

export function send(task: string | null, { text, files, about }: Written): void {
  const message: Pending = {
    clientId: crypto.randomUUID(),
    atMs: Date.now(),
    text,
    files,
    about,
    task,
    state: "sending",
    error: null,
  };
  updateThread(task, (t) => ({ ...withPending(t, (all) => [...all, message]), failed: false }));
  void deliver(message);
}

export function resend(message: Pending): void {
  void deliver(message);
}

/** Send, in order, what was written while Edmund was not there. */
export async function resendWaiting(): Promise<void> {
  const { thread, inTasks } = session.get();
  const waiting = [thread, ...Object.values(inTasks)].flatMap((t) => t.pending);
  for (const message of waiting) if (message.state === "waiting") await deliver(message);
}

export function discard({ clientId, task }: Pending): void {
  updateThread(task, (t) => withPending(t, (all) => all.filter((p) => p.clientId !== clientId)));
}

export function stop(task: string | null): void {
  void post("/stop", { task }).catch(() => {});
}

let loading = false;

export async function loadOlder(task: string | null): Promise<void> {
  const { before } = threadOf(session.get(), task);
  if (!before || loading) return;
  loading = true;
  try {
    const from = task === null ? "/messages" : `/tasks/${task}/messages`;
    const page = await get<ChatPage>(`${from}?before=${before}`);
    updateThread(task, (t) => withOlderPage(t, page));
  } catch {
    // Scrolling again asks again.
  } finally {
    loading = false;
  }
}

/** Enough of the number or address a link was made for, to know it as one's own. */
export const invitedAs = (ticket: string) => post<{ hint: string }>("/invited", { ticket });

export async function signIn(by: { ticket: string } | { code: string }): Promise<void> {
  await post("/open", by);
}

export async function signOut(which: { id?: string; all?: true } = {}): Promise<void> {
  await post("/sign-out", which);
  if (!which.id) signedOut();
}

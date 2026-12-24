import type { TopicState } from "@api/chat/types";
import { useMemo } from "react";
import { post } from "./api";
import type { Closing } from "./names";
import { session, useSession } from "./session";
import { createStore, useStore } from "./store";

/**
 * Closing what someone is done with. A topic or a task is closed itself, so
 * Edmund knows in Messages too. Anything else is put away from the page, and the thing is
 * untouched: a reminder still comes, a file is still among the files.
 */

const UNDO_MS = 7_000;

/** What was closed last, for as long as it can be taken back. */
type Closed = { title: string; what: Closing };
const last = createStore<{ closed: Closed | null; error: string | null }>({
  closed: null,
  error: null,
});
export const useLastClosed = () => useStore(last, (s) => s);

let timer: ReturnType<typeof setTimeout> | undefined;
function tell(now: { closed?: Closed; error?: string }): void {
  clearTimeout(timer);
  last.set({ closed: now.closed ?? null, error: now.error ?? null });
  if (now.closed || now.error) timer = setTimeout(() => tell({}), UNDO_MS);
}

/** Where each topic stood when it was closed here, to be put back as it was. */
const stood = new Map<string, TopicState>();

/** On the page at once. The server's own lists follow (state/connection.ts). */
function mark(what: Closing, closed: boolean): () => void {
  const { topics, tasks, closed: names } = session.get();
  if ("topic" in what) {
    const id = what.topic;
    const now = topics.items.find((t) => t.id === id)?.state;
    if (closed && now) stood.set(id, now);
    const state = closed ? "finished" : (stood.get(id) ?? "open");
    const items = topics.items.map((t) => (t.id === id ? { ...t, state } : t));
    session.set({ topics: { ...topics, items } });
  } else if ("task" in what) {
    session.set({ tasks: tasks.map((t) => (t.id === what.task ? { ...t, closed } : t)) });
  } else {
    const others = names.filter((n) => !what.things.includes(n));
    session.set({ closed: closed ? [...others, ...what.things] : others });
  }
  return () => session.set({ topics, tasks, closed: names });
}

async function put(what: Closing, closed: boolean): Promise<boolean> {
  const back = mark(what, closed);
  try {
    if ("topic" in what) await post(`/topics/${what.topic}`, { closed });
    else if ("task" in what) await post(`/tasks/${what.task}`, { closed });
    else await post("/closed", { things: what.things, closed });
    return true;
  } catch {
    back();
    tell({ error: closed ? "That could not be closed. Try again." : "That could not be opened." });
    return false;
  }
}

export async function close(title: string, what: Closing): Promise<void> {
  tell({ closed: { title, what } });
  await put(what, true);
}

export async function reopen(what: Closing): Promise<void> {
  tell({});
  await put(what, false);
}

/** Whether a thing has been put away. */
export function useIsClosed(): (name: string) => boolean {
  const closed = useSession((s) => s.closed);
  return useMemo(() => {
    const names = new Set(closed);
    return (name) => names.has(name);
  }, [closed]);
}

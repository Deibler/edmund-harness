import { useEffect } from "react";
import { get } from "./api";
import { createStore, useStore } from "./store";

/**
 * Things read from the server and shown in more than one place: the library,
 * the notes, the reminders. Each is kept once by its address, shown at once
 * when it is already here, and read again behind what is shown.
 */

type Entry = { data: unknown; error: string | null };
const NOTHING: Entry = { data: null, error: null };

const store = createStore<Record<string, Entry>>({});
const asking = new Map<string, Promise<void>>();
let era = 0;

async function read(path: string): Promise<void> {
  const mine = era;
  const put = (entry: Entry) => mine === era && store.set({ [path]: entry });
  try {
    put({ data: await get(path), error: null });
  } catch (err) {
    put({ data: store.get()[path]?.data ?? null, error: (err as Error).message });
  } finally {
    asking.delete(path);
  }
}

export function refresh(path: string): void {
  if (!asking.has(path)) asking.set(path, read(path));
}

export function refreshResources(): void {
  for (const path of Object.keys(store.get())) refresh(path);
}

/** Signed out: nothing read for that person stays, and no late answer puts it back. */
export function clearResources(): void {
  era++;
  asking.clear();
  store.set((now) => Object.fromEntries(Object.keys(now).map((path) => [path, NOTHING])));
}

/** Null reads nothing. */
export function useResource<T>(path: string | null): { data: T | null; error: string | null } {
  const entry = useStore(store, (s) => (path && s[path]) || NOTHING);
  useEffect(() => {
    if (path) refresh(path);
  }, [path]);
  return entry as { data: T | null; error: string | null };
}

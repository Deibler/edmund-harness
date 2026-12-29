import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type Behind, type Follow, follow } from "./follow";

/** One thing in a thread. */
export type Item = {
  /** The same before and after it has arrived. */
  key: string;
  id: string;
  /** Written here, and still on its way. */
  pending?: boolean;
};

const rowOf = (body: HTMLElement, id: string) =>
  body.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);

/** Keeps the end of `items` in view for whoever is there, and says when there is more below. */
export function useFollow(
  items: readonly Item[],
  busy: boolean,
  view: RefObject<HTMLElement | null>,
  body: RefObject<HTMLElement | null>,
  openAt?: string,
  /** One more each time it is gone to. */
  came?: number,
): { behind: Behind; toEnd: () => void } {
  const [behind, setBehind] = useState<Behind>("no");
  const following = useRef<Follow>(null);
  const seen = useRef<string>(undefined);
  const lastKey = items.at(-1)?.key;

  useEffect(() => {
    if (!view.current || !body.current) return;
    const first = openAt ? rowOf(body.current, openAt) : null;
    const started = follow(view.current, body.current, setBehind, first);
    following.current = started;
    return () => started.close();
  }, [view, body, openAt]);

  const waiting = items.at(-1)?.pending;
  const visits = useRef(came);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a visit that sends something is about that
  useLayoutEffect(() => {
    if (visits.current === came) return;
    visits.current = came;
    if (!waiting) following.current?.openAtEnd();
  }, [came]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new last row counts
  useLayoutEffect(() => {
    const before = seen.current;
    seen.current = lastKey;
    if (before === undefined || lastKey === undefined) return;
    const from = items.findLastIndex((i) => i.key === before);
    const first = items[from + 1];
    if (from < 0 || !first) return;
    const row = body.current && rowOf(body.current, first.id);
    const sentHere = items.slice(from + 1).some((i) => i.pending);
    if (row) following.current?.arrived(row, { sentHere, written: busy });
  }, [lastKey]);

  return { behind, toEnd: () => following.current?.toEnd() };
}

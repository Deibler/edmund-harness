import { useCallback, useState } from "react";
import { place } from "./place";

/**
 * State that belongs to one step of the way: which leaf of a list, which kind
 * was picked, what lay open. Going back to that step finds it as it was left.
 */
const kept = new Map<string, unknown>();

export function useKept<T>(name: string, first: T): [T, (value: T) => void] {
  const [key] = useState(() => `${place.get().at}/${name}`);
  const [value, setValue] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : first));
  const keep = useCallback(
    (next: T) => {
      kept.set(key, next);
      setValue(next);
    },
    [key],
  );
  return [value, keep];
}

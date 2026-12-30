import { useEffect, useState } from "react";

/** As long as `--quick` in theme.css, and a little more. */
const LEAVE_MS = 200;

type Shown<T> = { item: T; key: string };

/** What is shown now, last, and for a moment before it what it took the place of. */
export function useLeaving<T>(item: T, key: string): Shown<T>[] {
  const [shown, setShown] = useState<Shown<T>[]>([{ item, key }]);
  if (shown.at(-1)?.key !== key) {
    setShown([...shown.filter((s) => s.key !== key).slice(-1), { item, key }]);
  }
  useEffect(() => {
    if (shown.length < 2) return;
    const timer = setTimeout(() => setShown((s) => s.slice(-1)), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return shown.map((s) => (s.key === key ? { ...s, item } : s));
}

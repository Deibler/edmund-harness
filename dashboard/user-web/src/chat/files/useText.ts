import { useEffect, useState } from "react";

/** What a text file says. */
export function useText(url: string): { text: string | null; failed: boolean } {
  const [state, setState] = useState<{ text: string | null; failed: boolean }>({
    text: null,
    failed: false,
  });
  useEffect(() => {
    const leaving = new AbortController();
    fetch(url, { signal: leaving.signal })
      .then(async (res) =>
        setState(res.ok ? { text: await res.text(), failed: false } : { text: null, failed: true }),
      )
      .catch(() => leaving.signal.aborted || setState({ text: null, failed: true }));
    return () => leaving.abort();
  }, [url]);
  return state;
}

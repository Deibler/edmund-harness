import type { Conversation } from "./conversation.ts";
import type { Timeline } from "./timeline.ts";
import type { SearchHit } from "./types.ts";

/** Left to everybody else between two of one person's searches. */
const PAUSE_MS = 150;

/**
 * One search at a time for each person, with a pause after it. A search reads
 * thousands of messages and holds the only thread for about as long as the
 * pause, so a browser that asks for sixty at once would hold it for seconds.
 */
export function searchesInTurn(timeline: Timeline) {
  /** When each person's last search, and the pause after it, will be over. */
  const lines = new Map<string, Promise<void>>();
  return (of: Conversation, query: string): Promise<SearchHit[]> => {
    const found = (lines.get(of.sessionKey) ?? Promise.resolve()).then(() =>
      timeline.search(of, query),
    );
    const line = found
      .then(() => {})
      .catch(() => {})
      .then(() => Bun.sleep(PAUSE_MS))
      .then(() => {
        if (lines.get(of.sessionKey) === line) lines.delete(of.sessionKey);
      });
    lines.set(of.sessionKey, line);
    return found;
  };
}

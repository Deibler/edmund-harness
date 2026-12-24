import type { ChatDeps } from "./deps.ts";
import type { Topics } from "./types.ts";

const SHOWN = 80;

/** What the conversation has been about, as far as it has been sorted. */
export function topicsOf(deps: ChatDeps, sessionKey: string): Topics {
  return {
    items: deps.topics.list(sessionKey, SHOWN),
    sorting: deps.config.topics.enabled && deps.topics.progress(sessionKey)?.caughtUp !== true,
  };
}

import { createContext, useContext } from "react";
import { threadOf, useSession } from "./session";
import type { Thread } from "./thread";

/**
 * Which thread the parts of a page belong to: the conversation, or one task.
 * A field, a list of messages or a file dropped is the same thing in either,
 * and asks here where it is.
 */
export const InTask = createContext<string | null>(null);

/** The task these parts are in; null in the conversation. */
export const useTaskId = (): string | null => useContext(InTask);

export function useThread(): Thread {
  const task = useTaskId();
  return useSession((s) => threadOf(s, task));
}

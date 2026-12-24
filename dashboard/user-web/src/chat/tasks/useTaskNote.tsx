import { shortWhen } from "@/lib/time";
import type { Task } from "@api/chat/types";
import type { ReactNode } from "react";
import { useSession } from "../state/session";

/** At the end of a task's line: that he is at it, that he has answered, or when it was last talked about. */
export function useTaskNote({ id, unread, last }: Task): { note: ReactNode; waiting: boolean } {
  const working = useSession((s) => Boolean(s.inTasks[id]?.turn));
  if (working) {
    const note = <span className="spinner" role="img" aria-label="Edmund is working on it" />;
    return { note, waiting: false };
  }
  return { note: unread ? "New" : shortWhen(last.atMs), waiting: unread };
}

import type { Task, WorkItem } from "@api/chat/types";
import { useMemo } from "react";
import { usePlace } from "../state/place";
import { useSession } from "../state/session";
import { type Work, groupWork } from "./group";
import { aboutToStart, isRunning } from "./words";

/** One that has ended stands among the others on its job until all of them have. */
const ENDED = { done: "Finished", failed: "Did not finish", stopped: "Stopped" };

/** What an agent is doing at this moment. */
export const stepOf = (doing: Record<string, string>, w: WorkItem): string =>
  doing[w.id] ?? { ...ENDED, waiting: aboutToStart(w), running: "Working on it" }[w.status];

/** What is being done right now: agents' work by what it is for, and tasks but the one in front. */
export function useWorking(): { works: Work[]; tasks: Task[]; running: number } {
  const work = useSession((s) => s.work);
  const topics = useSession((s) => s.topics.items);
  const own = useSession((s) => s.tasks);
  const open = usePlace((s) => (s.page === "task" ? s.id : null));
  // The ids as one word: it changes when one starts or stops, not with every word he writes.
  const atWork = useSession((s) =>
    Object.keys(s.inTasks)
      .filter((id) => id !== open && s.inTasks[id]?.turn)
      .join(),
  );
  return useMemo(() => {
    const tasks = own.filter((t) => atWork.includes(t.id));
    return {
      works: groupWork(work, topics, isRunning),
      tasks,
      running: work.filter(isRunning).length + tasks.length,
    };
  }, [work, topics, own, atWork]);
}

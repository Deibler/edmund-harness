import { plural } from "@/lib/format";
import { rideWhole } from "@/lib/riders";
import { shortWhen } from "@/lib/time";
import type { Task } from "@api/chat/types";
import { SquarePenIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { CloseThis } from "../parts/Close";
import { useThread } from "../state/in-task";
import { useLooking } from "../state/looking";
import { usePlace } from "../state/place";
import { useSession } from "../state/session";
import { readTask, seeTask, useTask } from "../state/tasks";
import type { Thread } from "../state/thread";
import { show } from "../state/ui";
import { Conversation } from "../thread/Conversation";
import { ThreadHead } from "../thread/ThreadHead";
import { isRunning, placeOf } from "./words";

/**
 * A window for one thing, over the same field the conversation has. It begins
 * empty: what they write first is what it is about.
 */
export function TaskTalk({ id }: { id: string }) {
  const task = useTask(id);
  const thread = useThread();
  const { read } = thread;
  useEffect(() => {
    if (!read) void readTask(id);
  }, [id, read]);
  useSeen(id, task);
  const begun = thread.messages.length + thread.pending.length > 0;
  if (!begun) return read && !task ? <Blank /> : null;
  const title = task?.title ?? firstWords(thread);
  return (
    <section className="flex h-full flex-col">
      <ThreadHead
        icon={<SquarePenIcon />}
        title={title}
        line={<Line task={task} />}
        actions={task ? <CloseThis title={title} what={{ task: id }} closed={task.closed} /> : null}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        <Conversation />
      </div>
    </section>
  );
}

/** An answer has been read once it was in front of them. */
function useSeen(id: string, task: Task | undefined): void {
  const looking = useLooking();
  const here = usePlace((s) => s.page === "task" && s.id === id);
  const unread = task?.unread === true;
  useEffect(() => {
    if (unread && looking && here) seeTask(id);
  }, [id, unread, looking, here]);
}

/** Until it has a name. */
const firstWords = ({ messages, pending }: Thread): string =>
  (messages[0]?.text || pending[0]?.text || "New task").slice(0, 80);

function Line({ task }: { task: Task | undefined }) {
  const id = task?.id;
  const working = useThread().turn !== null;
  const agents = useSession((s) => s.work).filter((w) => w.task === id && isRunning(w));
  if (working) return "Task · Edmund is working on it";
  if (!task) return "Task";
  if (agents.length === 0) return `Task · ${task.closed ? "Closed" : shortWhen(task.last.atMs)}`;
  const [first] = agents;
  const watch = () => (agents.length === 1 ? show(...placeOf(first!)) : show("tasks"));
  return (
    <>
      Task ·{" "}
      <button type="button" onClick={watch}>
        {plural(agents.length, "agent")} working on it
      </button>
    </>
  );
}

/** It stands in the middle of what room there is. */
function Blank() {
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (page.current ? rideWhole(page.current, 0.5) : undefined), []);
  return (
    <div ref={page} className="blank arrive" data-words="">
      <h1>What do you want to work on?</h1>
      <p>
        A task is a separate window for one thing, like a trip or a document. For anything else,{" "}
        <button type="button" onClick={() => show("conversation")}>
          the conversation
        </button>{" "}
        is the place. Edmund knows about both.
      </p>
    </div>
  );
}

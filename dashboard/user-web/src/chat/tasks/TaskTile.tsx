import { plainWords, plural } from "@/lib/format";
import type { Task } from "@api/chat/types";
import { SquarePenIcon } from "lucide-react";
import { CloseMark } from "../parts/Close";
import { TileTitle } from "../parts/TileTitle";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { useTaskNote } from "./useTaskNote";
import { isRunning } from "./words";

/** One of their own tasks: what it is, and the last thing said in it. */
export function TaskTile({ task }: { task: Task }) {
  const { id, title, last, closed } = task;
  const { note, waiting } = useTaskNote(task);
  const agents = useSession((s) => s.work.filter((w) => w.task === id && isRunning(w)).length);
  return (
    <article className="tile">
      <span className="area-mark">
        <SquarePenIcon />
      </span>
      <TileTitle title={title} onOpen={() => show("task", id)} />
      <span className="tile-end">
        <span className="note tnum" data-waiting={waiting || undefined}>
          {note}
        </span>
        {closed ? null : <CloseMark title={title} what={{ task: id }} />}
      </span>
      <p>
        {last.from === "you" ? "You: " : ""}
        {plainWords(last.text) || "A file"}
      </p>
      {agents > 0 ? <footer>{plural(agents, "agent")} on it</footer> : null}
    </article>
  );
}

import type { Task } from "@api/chat/types";
import { PlusIcon } from "lucide-react";
import { CloseMark } from "../parts/Close";
import { isJob } from "../state/address";
import { usePlace } from "../state/place";
import { useSession } from "../state/session";
import { newTask } from "../state/tasks";
import { show } from "../state/ui";
import { WorkingCount } from "../tasks/WorkingButton";
import { useTaskNote } from "../tasks/useTaskNote";
import { useWorking } from "../tasks/useWorking";
import { RailRow } from "./RailRow";
import { TASKS } from "./places";

const MOST = 3;

/** Tasks hang under the conversation, being a way to talk to him about one thing on the side. */
export function TasksBranch() {
  const tasks = useSession((s) => s.tasks);
  const { page, id } = usePlace((s) => s);
  const { running } = useWorking();
  const { label, icon: Icon } = TASKS;
  return (
    <>
      <div className="rail-item">
        <RailRow
          icon={<Icon />}
          active={page === "tasks" || page === "work" || isJob(page)}
          tour="tasks"
          note={running > 0 ? <WorkingCount running={running} /> : null}
          onClick={() => show("tasks")}
        >
          {label}
        </RailRow>
        <button
          type="button"
          className="rail-add"
          aria-label="New task"
          title="New task"
          onClick={newTask}
        >
          <PlusIcon />
        </button>
      </div>
      {tasks
        .filter((t) => !t.closed)
        .slice(0, MOST)
        .map((t) => (
          <TaskRow key={t.id} task={t} active={page === "task" && id === t.id} />
        ))}
    </>
  );
}

function TaskRow({ task, active }: { task: Task; active: boolean }) {
  const { id, title } = task;
  return (
    <RailRow
      under
      active={active}
      {...useTaskNote(task)}
      onClick={() => show("task", id)}
      close={<CloseMark title={title} what={{ task: id }} />}
    >
      {title}
    </RailRow>
  );
}

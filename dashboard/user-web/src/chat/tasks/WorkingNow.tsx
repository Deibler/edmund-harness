import type { Task } from "@api/chat/types";
import { useRef } from "react";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { WorkingGroup } from "./WorkingGroup";
import { useWorking } from "./useWorking";

/** Everything being done at this moment: by Edmund in other tasks, and by agents. */
export function WorkingNow() {
  const now = useWorking();
  // As the last one finishes, what it stands on fades with it still there.
  const last = useRef(now);
  if (now.running > 0) last.current = now;
  const { tasks, works } = last.current;
  return (
    <>
      {tasks.length > 0 ? (
        <section className="working-group">
          <h3>Edmund, in your tasks</h3>
          {tasks.map((t) => (
            <TaskAtWork key={t.id} task={t} />
          ))}
        </section>
      ) : null}
      {works.map((w) => (
        <WorkingGroup key={w.id} work={w} />
      ))}
    </>
  );
}

function TaskAtWork({ task: { id, title } }: { task: Task }) {
  const step = useSession((s) => s.inTasks[id]?.turn?.steps.at(-1)?.label ?? "Thinking");
  return (
    <button type="button" className="agent-row" onClick={() => show("task", id)}>
      <span className="spinner" />
      <strong>{title}</strong>
      <span key={step} className="agent-step arrive">
        {step}
      </span>
    </button>
  );
}

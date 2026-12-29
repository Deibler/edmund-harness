import type { WorkItem } from "@api/chat/types";
import { usePlace } from "../state/place";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { TaskMark } from "./TaskMark";
import { TaskStatus } from "./TaskStatus";
import { stepOf } from "./useWorking";

/** One agent at work: what for, how long, and what it is doing. It opens to be watched. */
export function AgentRow({ item: w }: { item: WorkItem }) {
  const step = useSession((s) => stepOf(s.doing, w));
  const open = usePlace((s) => s.page === "agent" && s.id === w.id);
  return (
    <button
      type="button"
      className="agent-row"
      disabled={w.kind === "step"}
      aria-current={open ? "page" : undefined}
      onClick={() => show("agent", w.id)}
    >
      <TaskMark status={w.status} />
      <strong>{w.title}</strong>
      <span className="note tnum">
        <TaskStatus item={w} brief />
      </span>
      <span key={step} className="agent-step arrive">
        {step}
      </span>
    </button>
  );
}

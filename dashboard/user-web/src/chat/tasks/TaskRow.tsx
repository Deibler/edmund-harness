import type { WorkItem } from "@api/chat/types";
import { show } from "../state/ui";
import { TaskMark } from "./TaskMark";
import { TaskStatus } from "./TaskStatus";
import { placeOf } from "./words";

/**
 * A task on one line, which opens. Where it stands among what was said it is
 * `brief`, and one long step like drawing a picture opens nothing there: what
 * there is to see of it is where it was talked about.
 */
export function TaskRow({ item, brief }: { item: WorkItem; brief?: boolean }) {
  const line = (
    <>
      <TaskMark status={item.status} />
      <strong>{item.title}</strong>
      {brief ? (
        <span className="note tnum">
          <TaskStatus item={item} brief />
        </span>
      ) : (
        <span className="task-line tnum">{item.outcome ?? <TaskStatus item={item} />}</span>
      )}
    </>
  );
  if (brief && item.kind === "job") return <div className="task-row">{line}</div>;
  return (
    <button type="button" className="task-row" onClick={() => show(...placeOf(item))}>
      {line}
    </button>
  );
}

import type { WorkItem } from "@api/chat/types";
import type { Page } from "../state/address";
import { show } from "../state/ui";
import { TaskMark } from "./TaskMark";
import { TaskStatus } from "./TaskStatus";
import { placeOf } from "./words";

/**
 * A task on one line, which opens. Where it stands among what was said it is
 * `brief`, and one long step like drawing a picture opens nothing there: what
 * there is to see of it is where it was talked about.
 */
export function TaskRow({
  item,
  brief,
  opens = placeOf(item),
}: { item: WorkItem; brief?: boolean; opens?: [page: Page, id: string] }) {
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
  if (brief && item.kind === "step") return <div className="task-row">{line}</div>;
  return (
    <button type="button" className="task-row" onClick={() => show(...opens)}>
      {line}
    </button>
  );
}

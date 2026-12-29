import type { WorkItem } from "@api/chat/types";
import { TaskRow } from "./TaskRow";
import { asOne, eachWork } from "./group";
import { placeOfWork } from "./words";

/** What he went off to do, at the place in the talk where he said so. */
export function TaskCard({ items }: { items: WorkItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="line-card arrive mt-4 w-fit max-w-full">
      {eachWork(items).map((work) => (
        <TaskRow key={work.id} item={asOne(work)} brief opens={placeOfWork(work)} />
      ))}
    </div>
  );
}

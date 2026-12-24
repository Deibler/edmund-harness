import type { WorkItem } from "@api/chat/types";
import { TaskRow } from "./TaskRow";

/** What he went off to do, at the place in the talk where he said so. */
export function TaskCard({ items }: { items: WorkItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="line-card arrive mt-4 w-fit max-w-full">
      {items.map((t) => (
        <TaskRow key={t.id} item={t} brief />
      ))}
    </div>
  );
}

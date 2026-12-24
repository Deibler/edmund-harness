import { lasted } from "@/lib/time";
import type { WorkItem } from "@api/chat/types";
import { useNow } from "../state/now";
import { isRunning, statusAndWhen, statusOf } from "./words";

/** Where a task stands, counting while it runs. `brief` is only how long, beside a mark that says the rest. */
export function TaskStatus({ item, brief }: { item: WorkItem; brief?: boolean }) {
  const now = useNow(isRunning(item));
  if (!brief) return statusAndWhen(item, now);
  if (item.status === "failed" || item.status === "stopped") return statusOf(item, now);
  return lasted((item.endedMs ?? now) - item.startedMs);
}

import type { WorkStatus } from "@api/chat/types";
import { CheckIcon, CircleDashedIcon, MinusIcon } from "lucide-react";
import type { ReactNode } from "react";

const MARKS: Record<WorkStatus, ReactNode> = {
  waiting: <CircleDashedIcon />,
  running: <span className="spinner" />,
  done: <CheckIcon className="text-emerald!" />,
  failed: <MinusIcon className="text-destructive!" />,
  stopped: <MinusIcon />,
};

/** How a task is going, as a mark. */
export const TaskMark = ({ status }: { status: WorkStatus }) => (
  <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4">
    {MARKS[status]}
  </span>
);

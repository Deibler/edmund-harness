import { type DragEvent, type ReactNode, useRef, useState } from "react";
import { addFiles } from "../state/draft-files";
import { useTaskId } from "../state/in-task";

const holdsFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files");

/** Files dropped anywhere on the page go with the next message. */
export function DropArea({ children }: { children: ReactNode }) {
  const task = useTaskId();
  const [over, setOver] = useState(false);
  // Moving across what is inside sends an enter and a leave for each thing crossed.
  const depth = useRef(0);
  const at = (d: number) => {
    depth.current = d;
    setOver(d > 0);
  };
  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragEnter={(e) => holdsFiles(e) && at(depth.current + 1)}
      onDragLeave={(e) => holdsFiles(e) && at(depth.current - 1)}
      onDragOver={(e) => holdsFiles(e) && e.preventDefault()}
      onDrop={(e) => {
        if (!holdsFiles(e)) return;
        e.preventDefault();
        at(0);
        addFiles(task, e.dataTransfer.files);
      }}
    >
      {children}
      {over ? (
        <div className="arrive pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-3xl border-2 border-dashed border-primary bg-background/85 font-medium">
          Drop files to add them to your message
        </div>
      ) : null}
    </div>
  );
}

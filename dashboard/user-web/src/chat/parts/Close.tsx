import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { CheckIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { close, reopen } from "../state/closing";
import type { Closing } from "../state/names";

/** In the corner of a thing: they are done with it. With a mouse it shows on the thing pointed at. */
export function CloseMark({
  title,
  what,
  className,
}: { title: string; what: Closing; className?: string }) {
  return (
    <button
      type="button"
      aria-label={`Close ${title}`}
      title="Close"
      className={cn("close-mark", className)}
      onClick={() => void close(title, what)}
    >
      <XIcon />
    </button>
  );
}

/** The same on the page of the thing, which stays, and can be opened again from there. */
export function CloseThis({
  title,
  what,
  closed,
}: { title: string; what: Closing; closed: boolean }) {
  return (
    <Button
      size="lg"
      variant="outline"
      className="rounded-full px-4"
      onClick={() => void (closed ? reopen(what) : close(title, what))}
    >
      {closed ? <RotateCcwIcon /> : <CheckIcon />}
      {closed ? "Open again" : "Close"}
    </Button>
  );
}

import { cn } from "@/lib/utils";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "./ui/button";

/** Copies, and says so for a moment. With `words` it carries its name; without, only on hover. */
export function CopyButton({
  copy,
  label = "Copy",
  words,
  className,
}: { copy: () => Promise<void>; label?: string; words?: boolean; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const press = async () => {
    setState(
      await copy().then(
        () => "copied" as const,
        () => "failed" as const,
      ),
    );
    setTimeout(() => setState("idle"), 1_600);
  };
  const said = { idle: label, copied: "Copied", failed: "Could not copy" }[state];
  return (
    <Button
      variant="ghost"
      size={words ? "sm" : "icon-sm"}
      className={cn("tnum", className)}
      aria-label={words ? undefined : said}
      onClick={press}
    >
      {state === "copied" ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      {words ? <span aria-live="polite">{said}</span> : null}
    </Button>
  );
}

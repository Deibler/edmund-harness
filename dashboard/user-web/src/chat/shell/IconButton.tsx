import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ComponentProps, ReactNode } from "react";

/** A button that is only an icon, with its name on hover. A thumb gets a larger one. */
export function IconButton({
  label,
  hint,
  className,
  children,
  ...props
}: { label: string; hint?: string; children: ReactNode } & Omit<
  ComponentProps<typeof Button>,
  "children" | "className"
> & { className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-lg"
            aria-label={label}
            className={cn("rounded-full text-muted-foreground pointer-coarse:size-11", className)}
            {...props}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {hint ? <span className="opacity-60">{hint}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

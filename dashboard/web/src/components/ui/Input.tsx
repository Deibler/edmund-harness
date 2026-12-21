import { cn } from "@/lib/cn";
import { type InputHTMLAttributes, forwardRef } from "react";

type Props = InputHTMLAttributes<HTMLInputElement>;

export const Input = forwardRef<HTMLInputElement, Props>(function Input(
  { className, ...rest },
  ref,
) {
  return (
    <input
      ref={ref}
      className={cn(
        "min-w-0 w-full max-w-full bg-card border border-fg/20 rounded-lg px-3 py-2 text-sm text-fg placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent/70 focus:border-transparent disabled:opacity-50",
        className,
      )}
      {...rest}
    />
  );
});

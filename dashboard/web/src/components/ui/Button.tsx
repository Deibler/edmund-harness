import { cn } from "@/lib/cn";
import { type ButtonHTMLAttributes, forwardRef } from "react";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg";

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: Size;
};

const variantClass: Record<Variant, string> = {
  primary: "bg-fg text-card shadow-sm hover:bg-fg/90 focus-visible:ring-accent",
  secondary:
    "bg-card text-fg border border-fg/20 shadow-sm hover:border-fg/50 aria-pressed:bg-fg aria-pressed:text-card focus-visible:ring-muted",
  ghost: "bg-transparent text-muted hover:text-fg hover:bg-fg/5 focus-visible:ring-muted",
  danger:
    "bg-danger/10 text-danger border border-danger/30 hover:bg-danger/20 focus-visible:ring-danger",
};

const sizeClass: Record<Size, string> = {
  sm: "min-h-8 px-2.5 py-1.5 text-xs rounded-lg",
  md: "min-h-9 px-3.5 py-2 text-sm rounded-lg",
  lg: "min-h-11 px-4 py-2.5 text-sm rounded-lg",
};

export const Button = forwardRef<HTMLButtonElement, Props>(function Button(
  { className, variant = "secondary", size = "md", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 font-semibold leading-tight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:opacity-50 disabled:cursor-not-allowed",
        variantClass[variant],
        sizeClass[size],
        className,
      )}
      {...rest}
    />
  );
});

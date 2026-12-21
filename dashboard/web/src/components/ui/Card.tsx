import { cn } from "@/lib/cn";
import type { HTMLAttributes, PropsWithChildren } from "react";

export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("panel min-w-0 overflow-hidden", className)} {...rest} />;
}

export function CardHeader({
  title,
  subtitle,
  right,
}: PropsWithChildren<{ title: string; subtitle?: string; right?: React.ReactNode }>) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-4 border-b border-border">
      <div>
        <h3 className="text-[15px] font-semibold text-fg">{title}</h3>
        {subtitle ? <p className="text-xs text-muted mt-0.5">{subtitle}</p> : null}
      </div>
      {right}
    </div>
  );
}

export function CardBody({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(!className?.split(" ").includes("p-0") && "p-4 sm:p-5", className)}
      {...rest}
    />
  );
}

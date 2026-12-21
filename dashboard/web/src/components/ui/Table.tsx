import { cn } from "@/lib/cn";
import type { HTMLAttributes, PropsWithChildren, TdHTMLAttributes, ThHTMLAttributes } from "react";

export function Table({ className, ...rest }: HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="max-w-full overflow-x-auto">
      <table className={cn("w-full text-sm", className)} {...rest} />
    </div>
  );
}

export function Thead({ children }: PropsWithChildren) {
  return (
    <thead className="bg-fg/[0.035] text-muted text-[11px] uppercase tracking-[0.08em]">
      {children}
    </thead>
  );
}

export function Tr({ className, ...rest }: HTMLAttributes<HTMLTableRowElement>) {
  return (
    <tr
      className={cn("border-b border-border last:border-b-0 hover:bg-fg/[0.025]", className)}
      {...rest}
    />
  );
}

export function Th({ className, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th
      className={cn("text-left font-semibold px-4 py-3 whitespace-nowrap", className)}
      {...rest}
    />
  );
}

export function Td({ className, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) {
  return <td className={cn("px-4 py-3 align-middle", className)} {...rest} />;
}

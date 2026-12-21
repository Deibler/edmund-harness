import type { ReactNode } from "react";

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between flex-wrap gap-4 mb-6">
      <div className="min-w-0 max-w-3xl flex-1 basis-48">
        <h1 className="font-heading text-[2rem] sm:text-4xl leading-tight font-semibold tracking-tight text-fg">
          {title}
        </h1>
        {description ? (
          <p className="text-sm text-muted mt-1.5 leading-relaxed">{description}</p>
        ) : null}
      </div>
      {actions ? (
        <div className="flex items-center flex-wrap gap-2 max-w-full">{actions}</div>
      ) : null}
    </div>
  );
}

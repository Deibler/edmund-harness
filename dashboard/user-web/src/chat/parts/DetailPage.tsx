import type { ReactNode } from "react";

/** The page of one thing: what it is and what can be done with it, its story, and what belongs to it. */
export function DetailPage({
  icon,
  title,
  line,
  actions,
  aside,
  children,
}: {
  icon: ReactNode;
  title: string;
  line: ReactNode;
  actions?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="detail" data-words="">
      <header>
        <span className="area-mark size-12!">{icon}</span>
        <div className="title">
          <h1>{title}</h1>
          <p className="tnum text-sm text-muted-foreground">{line}</p>
        </div>
        <div className="flex flex-wrap gap-2 empty:hidden">{actions}</div>
      </header>
      <div>{children}</div>
      <aside>{aside}</aside>
    </div>
  );
}

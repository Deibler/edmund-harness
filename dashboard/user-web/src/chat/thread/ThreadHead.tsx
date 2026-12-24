import type { ReactNode } from "react";

/** What a thread that is not the conversation is, in a line over it: a task, an agent, a topic. */
export function ThreadHead({
  icon,
  title,
  line,
  actions,
}: { icon: ReactNode; title: string; line: ReactNode; actions?: ReactNode }) {
  return (
    <header className="thread-head">
      <span className="area-mark">{icon}</span>
      <div className="min-w-0 flex-1">
        <h1>{title}</h1>
        <p className="tnum">{line}</p>
      </div>
      {actions}
    </header>
  );
}

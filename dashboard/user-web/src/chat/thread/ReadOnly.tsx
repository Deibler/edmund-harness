import { EyeIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ThreadHead } from "./ThreadHead";

/**
 * A thread that is looked at and not written in: an agent at work, or all that
 * was said about a topic. It is set like the conversation. What tells the two
 * apart is the shade around the edges of the page (styles/read-only.css), the
 * name at the top, and what stands in the place of the field.
 */
export function ReadOnly({
  icon,
  title,
  line,
  why,
  actions,
  children,
}: {
  icon: ReactNode;
  title: string;
  line: ReactNode;
  /** Why nothing can be written here. */
  why: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="read-only">
      <ThreadHead icon={icon} title={title} line={line} />
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      <NotHere why={why}>{actions}</NotHere>
    </section>
  );
}

/** What a group's page says of itself: whoever has its link can only look. */
export const IN_GROUP = "To ask for something, text the group.";

/** In the place of the field: why there is none, and what can be done instead. */
export function NotHere({ why, children }: { why: string; children?: ReactNode }) {
  return (
    <footer>
      <p>
        <EyeIcon />
        <span>
          <strong>Read only</strong>
          <span className="why">. {why}</span>
        </span>
      </p>
      {children ? <div>{children}</div> : null}
    </footer>
  );
}

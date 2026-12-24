import { plural } from "@/lib/format";
import { AgentRow } from "./AgentRow";
import type { Work } from "./group";

/** One thing being worked on, and each agent on it. */
export function WorkingGroup({ work: { title, items } }: { work: Work }) {
  const only = items.length === 1 && items[0]!.title === title;
  return (
    <section className="working-group">
      {only ? null : <h3>{title ?? `${plural(items.length, "agent")} on one job`}</h3>}
      {items.map((w) => (
        <AgentRow key={w.id} item={w} />
      ))}
    </section>
  );
}

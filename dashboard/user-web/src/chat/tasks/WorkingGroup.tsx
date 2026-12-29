import { plural } from "@/lib/format";
import { ChevronRightIcon } from "lucide-react";
import { show } from "../state/ui";
import { AgentRow } from "./AgentRow";
import type { Work } from "./group";

/** One thing being worked on, and each agent on it. */
export function WorkingGroup({ work: { id, title, job, items } }: { work: Work }) {
  const only = items.length === 1 && items[0]!.title === title;
  const name = title ?? `${plural(items.length, "agent")} on one job`;
  return (
    <section className="working-group">
      {only ? null : (
        <h3>
          {job ? (
            <button type="button" onClick={() => show("job", id)}>
              {name}
              <ChevronRightIcon />
            </button>
          ) : (
            name
          )}
        </h3>
      )}
      {items.map((w) => (
        <AgentRow key={w.id} item={w} />
      ))}
    </section>
  );
}

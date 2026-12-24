import { plural } from "@/lib/format";
import { shortWhen } from "@/lib/time";
import { LayersIcon } from "lucide-react";
import { CloseMark } from "../parts/Close";
import { TileTitle } from "../parts/TileTitle";
import { nameOf } from "../state/names";
import { show } from "../state/ui";
import { AreaIcon } from "../topics/AreaIcon";
import { type Work, nameOfWork } from "./group";
import { placeOf, statusOf } from "./words";

/** What was done for one thing: what it was, what came of it, and how much there is to it. */
export function WorkTile({ work, closed }: { work: Work; closed: boolean }) {
  const { id, area, items } = work;
  const title = nameOfWork(work);
  const latest = items[0]!;
  const many = items.length > 1;
  const open = () => (many ? show("work", id) : show(...placeOf(latest)));
  return (
    <article className="tile work-tile">
      <span className="area-mark">{area ? <AreaIcon area={area} /> : <LayersIcon />}</span>
      <TileTitle title={title} onOpen={open} />
      <span className="tile-end">
        <span className="note">{shortWhen(latest.endedMs ?? latest.startedMs)}</span>
        {closed ? null : (
          <CloseMark title={title} what={{ things: items.map((w) => nameOf.agent(w.id)) }} />
        )}
      </span>
      <p>{items.find((i) => i.outcome)?.outcome ?? (many ? `Latest: ${latest.title}` : "")}</p>
      <footer className="tnum">
        {many ? plural(items.length, "agent") : statusOf(latest, Date.now())}
      </footer>
    </article>
  );
}

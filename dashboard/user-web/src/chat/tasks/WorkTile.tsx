import { plural } from "@/lib/format";
import { shortWhen } from "@/lib/time";
import { LayersIcon } from "lucide-react";
import { CloseMark } from "../parts/Close";
import { TileTitle } from "../parts/TileTitle";
import { nameOf } from "../state/names";
import { show } from "../state/ui";
import { AreaIcon } from "../topics/AreaIcon";
import { type Work, asOne, nameOfWork } from "./group";
import { placeOfWork, statusOf } from "./words";

/** What was done for one thing: what it was, what came of it, and how much there is to it. */
export function WorkTile({ work, closed }: { work: Work; closed: boolean }) {
  const { area, items, job } = work;
  const title = nameOfWork(work);
  const latest = items[0]!;
  const many = items.length > 1;
  // On a job they go by names that say nothing here: what it was for does.
  const about = job ? latest.team?.about : many ? `Latest: ${latest.title}` : "";
  return (
    <article className="tile work-tile">
      <span className="area-mark">{area ? <AreaIcon area={area} /> : <LayersIcon />}</span>
      <TileTitle title={title} onOpen={() => show(...placeOfWork(work))} />
      <span className="tile-end">
        <span className="note">{shortWhen(latest.endedMs ?? latest.startedMs)}</span>
        {closed ? null : (
          <CloseMark title={title} what={{ things: items.map((w) => nameOf.agent(w.id)) }} />
        )}
      </span>
      <p>{items.find((i) => i.outcome)?.outcome ?? about}</p>
      <footer className="tnum">
        {many && !job ? plural(items.length, "agent") : statusOf(asOne(work), Date.now())}
      </footer>
    </article>
  );
}

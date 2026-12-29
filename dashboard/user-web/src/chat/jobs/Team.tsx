import type { JobHelper, JobPage } from "@api/chat/types";
import type { ReactNode } from "react";
import { useNow } from "../state/now";
import { Edmund, Face } from "./Face";
import { doingOf, isWaiting } from "./words";

/** Everyone on the job, in a row: press one to look at that one only. */
export function Team({
  job,
  picked,
  onPick,
}: { job: JobPage; picked: JobHelper | undefined; onPick: (helper: string | null) => void }) {
  const now = useNow(job.endedMs === null);
  return (
    <nav className="team" aria-label="Who is on it">
      <Member on={!picked} face={<Edmund />} name="Everyone" onClick={() => onPick(null)} />
      {job.helpers.map((h) => (
        <Member
          key={h.id}
          on={picked?.id === h.id}
          face={<Face helper={h} live />}
          name={h.name}
          doing={doingOf(h, now)}
          waiting={isWaiting(h)}
          onClick={() => onPick(h.id)}
        />
      ))}
    </nav>
  );
}

function Member({
  on,
  face,
  name,
  doing,
  waiting,
  onClick,
}: {
  on: boolean;
  face: ReactNode;
  name: string;
  doing?: string;
  waiting?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick}>
      {face}
      <span className="min-w-0">
        <strong>
          {name}
          {waiting ? (
            <i>
              <span className="sr-only">Waiting for an answer</span>
            </i>
          ) : null}
        </strong>
        {doing ? <small>{doing}</small> : null}
      </span>
    </button>
  );
}

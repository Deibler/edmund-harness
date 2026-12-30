import type { JobPage, JobTrigger } from "@api/chat/types";
import { CheckIcon, CircleDashedIcon, MinusIcon } from "lucide-react";
import { type CSSProperties, useMemo, useSyncExternalStore } from "react";
import { useNow } from "../state/now";
import { Edmund, Face } from "./Face";
import { type Spot, lineTo, sceneOf } from "./spots";
import { doingOf } from "./words";

/** In rem, as in styles/jobs.css: a face, one row of helpers, and the gap a line leaves at each end. */
const FACE = 3.5;
const ROW = 10.5;
const FIRST = FACE + 3.25;
const GAP = 0.5;
/** Down to under a name and what it is doing. */
const NODE = 7.75;

const wide = matchMedia("(min-width: 40rem)");
const useAcross = () =>
  useSyncExternalStore(
    (tell) => {
      wide.addEventListener("change", tell);
      return () => wide.removeEventListener("change", tell);
    },
    () => (wide.matches ? 4 : 3),
  );

const topOf = (row: number) => FIRST + row * ROW;

/** Edmund, who he sent off, and who waits for whom. Press one to look at what it does. */
export function Scene({ job, onPick }: { job: JobPage; onPick: (helper: string) => void }) {
  const { helpers, triggers } = job;
  const across = useAcross();
  const now = useNow(job.endedMs === null);
  const { spots, rows } = useMemo(() => sceneOf(helpers, across), [helpers, across]);
  const height = topOf(rows) - (ROW - NODE) + GAP;
  const never = new Set(triggers.filter((t) => t.state === "never").map((t) => t.starts));
  // One that starts a helper is in the drawing already.
  const others = triggers.filter((t) => t.starts === null);
  return (
    <>
      <div className="scene" style={{ height: `${height}rem` }}>
        <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" aria-hidden="true">
          {spots.map((s) => (
            <Lines key={s.helper.id} spot={s} spots={spots} />
          ))}
        </svg>
        <div className="scene-node" style={{ left: "50%", top: 0 }}>
          <Edmund />
          <span className="sr-only">Edmund</span>
        </div>
        {spots.map(({ helper: h, x, row }, i) => (
          <button
            type="button"
            key={h.id}
            className="scene-node"
            style={
              {
                left: `${x}%`,
                top: `${topOf(row)}rem`,
                "--nth": i,
                "--across": across,
              } as CSSProperties
            }
            onClick={() => onPick(h.id)}
          >
            <Face helper={h} live />
            <strong>{h.name}</strong>
            <small>
              {h.state === "stopped" && never.has(h.id) ? "Never started" : doingOf(h, now)}
            </small>
          </button>
        ))}
      </div>
      {others.length > 0 ? (
        <ul className="triggers">
          {others.map((t) => (
            <Trigger key={t.text} trigger={t} />
          ))}
        </ul>
      ) : null}
    </>
  );
}

function Lines({ spot: { helper, x, row, after }, spots }: { spot: Spot; spots: readonly Spot[] }) {
  const to = topOf(row) - GAP;
  const from = after.flatMap((id) => {
    const s = spots.find((o) => o.helper.id === id);
    return s ? [{ x: s.x, y: topOf(s.row) + NODE, row: s.row }] : [];
  });
  const ends = from.length > 0 ? from : [{ x: 50, y: FACE + GAP, row: -1 }];
  // The gaps of one row are open in the next but not in both: past two, only the end of a line has room.
  const near = ends.map((f) =>
    row - f.row > 2 ? { x, y: topOf(row - 1) + NODE, row: row - 1 } : f,
  );
  const lines = [...new Map(near.map((f) => [f.x, f])).values()];
  return lines.map((f) => (
    <path
      key={f.x}
      d={lineTo([f.x, f.y], [x, to], topOf(f.row + 1) - GAP)}
      data-waits={helper.state === "held" || undefined}
    />
  ));
}

const MARKS = {
  set: { icon: <CircleDashedIcon />, says: "Not yet" },
  fired: { icon: <CheckIcon />, says: "Happened" },
  never: { icon: <MinusIcon />, says: "Never happened" },
};

function Trigger({ trigger: { text, state } }: { trigger: JobTrigger }) {
  const { icon, says } = MARKS[state];
  return (
    <li>
      {icon}
      <span>
        {text}
        <span className={state === "never" ? "" : "sr-only"}> · {says}</span>
      </span>
    </li>
  );
}

import { Liquid } from "@/components/Liquid";
import { Star } from "@/components/Star";
import { Wordmark } from "@/components/Wordmark";
import type { JobPicture } from "@api/chat/types";
import { lineTo, sceneOf } from "../chat/jobs/spots";

/** How many stand beside each other. */
const ACROSS = 4;
/** In rem: the box the team is drawn in, and the most room a face is given. */
const BOX = { width: 15.5, height: 14.5 };
const FACE = 3.75;

/**
 * The picture of a link to a job: its title, and Edmund with who he sent off.
 * Messages keeps the picture it first loads, so nothing on it is about how the
 * job is going.
 */
export function JobCard({ title, team }: JobPicture) {
  const { spots, rows } = sceneOf(team, ACROSS);
  const step = Math.min(BOX.height / (rows + 0.6), FACE * 1.9);
  const face = Math.min(FACE, step * 0.6);
  const height = rows * step + face;
  const topOf = (row: number) => (row + 1) * step;
  const across = (x: number) => (x * BOX.width) / 100;
  const room = face * 0.14;
  return (
    <div className="card-job">
      <div className="card-says">
        <Wordmark size="lg" className="card-by" />
        <h1 data-long={title.length > 26 || undefined}>{title}</h1>
      </div>
      <Liquid>
        <div data-drop="clear" className="card-glass">
          <div className="card-team" style={{ width: `${BOX.width}rem`, height: `${height}rem` }}>
            <svg viewBox={`0 0 ${BOX.width} ${height}`} aria-hidden="true">
              {spots.flatMap(({ helper, x, row, after }) => {
                const from = spots.filter((s) => after.includes(s.helper.id));
                const starts =
                  from.length > 0
                    ? from.map((s) => ({ x: across(s.x), row: s.row }))
                    : [{ x: BOX.width / 2, row: -1 }];
                return starts.map((s) => (
                  <path
                    key={`${helper.id}/${s.x}`}
                    d={lineTo(
                      [s.x, topOf(s.row) + face + room],
                      [across(x), topOf(row) - room],
                      topOf(s.row + 1) - room,
                    )}
                  />
                ));
              })}
            </svg>
            <span className="face" data-edmund="" style={at(BOX.width / 2, 0, face)}>
              <Star />
            </span>
            {spots.map(({ helper, x, row }) => (
              <span key={helper.id} className="face" style={at(across(x), topOf(row), face)}>
                {helper.letter ?? <Star />}
              </span>
            ))}
          </div>
        </div>
      </Liquid>
    </div>
  );
}

const at = (x: number, top: number, face: number) =>
  ({ left: `${x}rem`, top: `${top}rem`, "--size": `${face}rem` }) as React.CSSProperties;

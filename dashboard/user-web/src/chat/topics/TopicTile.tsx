import type { Topic } from "@api/chat/types";
import { CloseMark } from "../parts/Close";
import { TileTitle } from "../parts/TileTitle";
import { show } from "../state/ui";
import { AreaIcon } from "./AreaIcon";
import { headline } from "./headline";
import { topicWhen } from "./words";

/** A topic at a glance: what it is, where it stands, and the one number or date that matters. */
export function TopicTile({ topic: t }: { topic: Topic }) {
  const waiting = t.state === "waiting" || undefined;
  const key = headline(t);
  return (
    <article className="tile topic-tile">
      <span className="area-mark">
        <AreaIcon area={t.area} />
      </span>
      <TileTitle title={t.title} onOpen={() => show("topic", t.id)} />
      <span className="tile-end">
        <span className="note" data-waiting={waiting}>
          {topicWhen(t)}
        </span>
        {t.state === "finished" ? null : <CloseMark title={t.title} what={{ topic: t.id }} />}
      </span>
      <p>{t.summary}</p>
      {key ? (
        <footer className="tnum">
          <strong>
            {key.value}
            {key.unit ? ` ${key.unit}` : ""}
          </strong>
          <span>{key.label}</span>
        </footer>
      ) : null}
    </article>
  );
}

import { CloseMark } from "../parts/Close";
import { usePlace } from "../state/place";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { AreaIcon } from "../topics/AreaIcon";
import { toPickUp, topicWhen } from "../topics/words";
import { RailRow } from "./RailRow";

const TOPICS = 3;

/** Topics one press away, those waiting for an answer first. */
export function PickUp() {
  const items = useSession((s) => s.topics.items);
  const open = usePlace((s) => (s.page === "topic" || s.page === "said" ? s.id : null));
  const topics = toPickUp(items, TOPICS);
  if (topics.length === 0) return null;
  const [first, ...rest] = topics.map((t) => (
    <RailRow
      key={t.id}
      icon={<AreaIcon area={t.area} />}
      active={open === t.id}
      waiting={t.state === "waiting"}
      note={topicWhen(t)}
      onClick={() => show("topic", t.id)}
      close={<CloseMark title={t.title} what={{ topic: t.id }} />}
    >
      {t.title}
    </RailRow>
  ));
  return (
    <div className="rail-fits">
      <div>
        <h2 className="rail-title">Pick up again</h2>
        {first}
      </div>
      {rest}
    </div>
  );
}

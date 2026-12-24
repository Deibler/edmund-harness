import { Empty, PageTitle } from "@/components/PageTitle";
import { useRoom } from "@/lib/room";
import type { TopicArea } from "@api/chat/types";
import { Chips } from "../parts/Chips";
import { Choice } from "../parts/Choice";
import { Pager } from "../parts/Pager";
import { useKept } from "../state/kept";
import { useSession } from "../state/session";
import { AreaIcon } from "./AreaIcon";
import { TopicTile } from "./TopicTile";
import { AREAS, toPickUp } from "./words";

/** A board of what they have been talking about: each card is a matter to go on with. */
export default function TopicsPage() {
  const { items, sorting } = useSession((s) => s.topics);
  const room = useRoom();
  const [state, setState] = useKept<"open" | "finished">("topics/state", "open");
  const [area, setArea] = useKept<TopicArea | "all">("topics/area", "all");
  const open = toPickUp(items, items.length);
  const finished = items.filter((t) => t.state === "finished");
  const listed = state === "finished" ? finished : open;
  const used = (Object.keys(AREAS) as TopicArea[]).filter((a) => listed.some((t) => t.area === a));
  const kind = area !== "all" && used.includes(area) ? area : "all";
  const shown = listed.filter((t) => kind === "all" || t.area === kind);
  return (
    <>
      <PageTitle title="Topics" lede="What you two have been talking about." />
      {sorting ? (
        <p className="arrive flex items-center gap-2.5 pb-6 text-sm text-muted-foreground">
          <span className="spinner" />
          Reading back through your messages. The first time takes a few minutes.
        </p>
      ) : null}
      {!sorting && items.length === 0 ? (
        <Empty>Nothing yet. Topics appear as you talk about things worth coming back to.</Empty>
      ) : null}
      {items.length > 0 ? (
        <div className="filters">
          <Chips
            value={state}
            onChange={setState}
            options={[
              { value: "open", label: "Still open", count: open.length },
              { value: "finished", label: "Closed", count: finished.length },
            ]}
          />
          <Choice
            label="Kind"
            value={kind}
            onChange={setArea}
            options={[
              { value: "all", label: "Every kind" },
              ...used.map((a) => ({ value: a, label: AREAS[a], icon: <AreaIcon area={a} /> })),
            ]}
          />
        </div>
      ) : null}
      {shown.length > 0 ? (
        <Pager
          key={`${state}/${kind}`}
          name={`topics/${state}/${kind}`}
          items={shown}
          idOf={(t) => t.id}
          width={17.5}
          height={room ? 9.25 : 6.25}
        >
          {(t) => <TopicTile topic={t} />}
        </Pager>
      ) : null}
    </>
  );
}

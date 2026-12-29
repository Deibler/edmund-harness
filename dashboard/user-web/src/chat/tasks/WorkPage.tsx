import { Empty } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import { plural } from "@/lib/format";
import { shortWhen } from "@/lib/time";
import { LayersIcon } from "lucide-react";
import { useMemo } from "react";
import { CloseThis } from "../parts/Close";
import { DetailPage } from "../parts/DetailPage";
import { Pager } from "../parts/Pager";
import { useIsClosed } from "../state/closing";
import { nameOf } from "../state/names";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { AreaIcon } from "../topics/AreaIcon";
import { TaskRow } from "./TaskRow";
import { groupWork, nameOfWork } from "./group";
import { isRunning } from "./words";

/** Everything Edmund had done for one thing, each a line that opens. */
export default function WorkPage({ id }: { id: string }) {
  const work = useSession((s) => s.work);
  const topics = useSession((s) => s.topics.items);
  const isClosed = useIsClosed();
  const found = useMemo(() => groupWork(work, topics).find((w) => w.id === id), [work, topics, id]);
  if (!found) return <Empty>This is no longer here.</Empty>;
  const { items, area } = found;
  const topic = topics.find((t) => t.id === id);
  const over = items.filter((w) => !isRunning(w)).map((w) => nameOf.agent(w.id));
  const title = nameOfWork(found);
  return (
    <DetailPage
      icon={area ? <AreaIcon area={area} /> : <LayersIcon />}
      title={title}
      line={`${plural(items.length, "agent")} · ${shortWhen(items[0]!.startedMs)}`}
      actions={
        <>
          {topic ? (
            <Button size="lg" className="rounded-full px-5" onClick={() => show("topic", topic.id)}>
              Open the topic
            </Button>
          ) : null}
          {over.length > 0 ? (
            <CloseThis title={title} what={{ things: over }} closed={over.every(isClosed)} />
          ) : null}
        </>
      }
    >
      <Pager
        name={`work/${id}`}
        className="ruled"
        items={items}
        idOf={(w) => w.id}
        width={26}
        height={4.75}
        gap={0}
        most={2}
        down
      >
        {(w) => <TaskRow item={w} />}
      </Pager>
    </DetailPage>
  );
}

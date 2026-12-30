import { Empty } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import type { WorkItem } from "@api/chat/types";
import { LayersIcon } from "lucide-react";
import { CloseThis } from "../parts/Close";
import { useIsClosed } from "../state/closing";
import { write } from "../state/draft";
import { nameOf } from "../state/names";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { IN_GROUP, ReadOnly } from "../thread/ReadOnly";
import { AreaIcon } from "../topics/AreaIcon";
import { AgentThread } from "./AgentThread";
import { TaskStatus } from "./TaskStatus";
import { useAgent } from "./useAgent";
import { isRunning } from "./words";

/** One agent, to be watched while it works and read when it is done. */
export default function AgentPage({ id }: { id: string }) {
  const { item, thread, error } = useAgent(id);
  const topic = useSession((s) => s.topics.items.find((t) => t.id === item?.topicId));
  const isClosed = useIsClosed();
  const group = useSession((s) => s.group);
  if (!item) return error ? <Empty>{error}</Empty> : null;
  const { title } = item;
  const name = nameOf.agent(id);
  return (
    <ReadOnly
      icon={topic ? <AreaIcon area={topic.area} /> : <LayersIcon />}
      title={title}
      line={
        <>
          Agent · <TaskStatus item={item} />
          {group ? null : <Team item={item} />}
        </>
      }
      why={group ? IN_GROUP : "Only Edmund talks to this agent."}
      actions={
        group ? null : (
          <>
            {isRunning(item) ? null : (
              <CloseThis title={title} what={{ things: [name] }} closed={isClosed(name)} />
            )}
            <Button
              variant="outline"
              size="lg"
              className="rounded-full px-5"
              onClick={() => write({ about: { kind: "agent", id, title }, task: item.task })}
            >
              Ask Edmund about it
            </Button>
          </>
        )
      }
    >
      {thread ? <AgentThread item={item} thread={thread} /> : null}
    </ReadOnly>
  );
}

/** Sent off with others for the same thing: the way to them. */
function Team({ item: { team } }: { item: WorkItem }) {
  const size = useSession((s) => (team ? s.work.filter((w) => w.team?.id === team.id).length : 0));
  if (!team || size < 2) return null;
  return (
    <>
      {" · "}
      <button type="button" onClick={() => show("work", team.id)}>
        One of {size} on this job
      </button>
    </>
  );
}

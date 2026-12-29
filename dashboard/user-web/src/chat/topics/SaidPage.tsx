import { Empty } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import type { TopicThread } from "@api/chat/types";
import { useMemo } from "react";
import { rowsOf } from "../state/layout";
import { useResource } from "../state/resource";
import { useSession } from "../state/session";
import { MessageList } from "../thread/MessageList";
import { ReadOnly } from "../thread/ReadOnly";
import { AreaIcon } from "./AreaIcon";
import { goOn } from "./SayNext";
import { topicWhen } from "./words";

/** Everything that was said about a topic, taken out of the conversation. */
export default function SaidPage({ id }: { id: string }) {
  const { data, error } = useResource<TopicThread>(`/topics/${id}`);
  const topic = useSession((s) => s.topics.items.find((t) => t.id === id));
  const rows = useMemo(() => rowsOf(data?.messages ?? []), [data]);
  if (!topic) return <Empty>{error ?? "This topic is no longer here."}</Empty>;
  return (
    <ReadOnly
      icon={<AreaIcon area={topic.area} />}
      title={topic.title}
      line={`What was said about it · ${topicWhen(topic)}`}
      why="These are parts of your conversation."
      actions={
        <Button size="lg" className="rounded-full px-5" onClick={() => goOn(topic)}>
          Continue this
        </Button>
      }
    >
      {data ? <MessageList rows={rows} busy={false} /> : null}
    </ReadOnly>
  );
}

import { Empty } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import type { ChatFile, ChatMessage, Topic, TopicThread } from "@api/chat/types";
import { FileCard } from "../files/MessageFiles";
import { CloseThis } from "../parts/Close";
import { DetailPage } from "../parts/DetailPage";
import { rowsOf } from "../state/layout";
import { useResource } from "../state/resource";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { TaskRow } from "../tasks/TaskRow";
import { type Work, asOne, eachWork } from "../tasks/group";
import { placeOfWork } from "../tasks/words";
import { MessageRow } from "../thread/MessageRow";
import { AreaIcon } from "./AreaIcon";
import { Countdown } from "./Countdown";
import { Facts } from "./Facts";
import { SayNext, goOn } from "./SayNext";
import { AREAS, topicWhen } from "./words";

/** One matter: where it stands, everything said about it, and what came of it. */
export default function TopicPage({ id }: { id: string }) {
  const { data, error } = useResource<TopicThread>(`/topics/${id}`);
  const topic = useSession((s) => s.topics.items.find((t) => t.id === id));
  const work = useSession((s) => s.work);
  if (!topic) return <Empty>{error ?? "This topic is no longer here."}</Empty>;
  const messages = data?.messages ?? [];
  const files = messages.flatMap((m) => m.files).filter((f) => f.kind === "file" && f.url);
  const tasks = eachWork(work.filter((w) => w.topicId === id));
  const closed = topic.state === "finished";
  return (
    <DetailPage
      icon={<AreaIcon area={topic.area} />}
      title={topic.title}
      line={`${AREAS[topic.area]} · ${closed ? "Closed" : topicWhen(topic)}`}
      actions={
        <>
          <Button size="lg" className="rounded-full px-5" onClick={() => goOn(topic)}>
            Continue this
          </Button>
          <CloseThis title={topic.title} what={{ topic: id }} closed={closed} />
        </>
      }
      aside={<Beside topic={topic} files={files} tasks={tasks} />}
    >
      <p className="standing">{topic.summary}</p>
      <SayNext topic={topic} />
      {data ? <Said id={id} messages={messages} /> : null}
    </DetailPage>
  );
}

/** Of each kind, at the side: all of them are on their own pages. */
const BESIDE = 4;

function Beside({ topic, files, tasks }: { topic: Topic; files: ChatFile[]; tasks: Work[] }) {
  return (
    <>
      <Countdown day={topic.day} />
      <Facts topic={topic} />
      {files.length > 0 ? (
        <section>
          <h2 className="group-title">Files</h2>
          <div className="grid gap-2">
            {files.slice(-BESIDE).map((f) => (
              <FileCard key={f.url} file={f} />
            ))}
          </div>
        </section>
      ) : null}
      {tasks.length > 0 ? (
        <section>
          <h2 className="group-title">What Edmund did for it</h2>
          <div className="line-card">
            {tasks.slice(0, BESIDE).map((t) => (
              <TaskRow key={t.id} item={asOne(t)} brief opens={placeOfWork(t)} />
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}

/** The last of it, which is where they go on from. */
const LAST = 3;

function Said({ id, messages }: { id: string; messages: ChatMessage[] }) {
  if (messages.length === 0) return null;
  const rows = rowsOf(messages);
  return (
    <section className="excerpt">
      <h2 className="group-title pb-0!">What was said last</h2>
      <div>
        {rows.slice(-LAST).map((row) => (
          <MessageRow key={row.message.id} row={row} />
        ))}
      </div>
      <Button
        variant="outline"
        size="lg"
        className="rounded-full px-4"
        onClick={() => show("said", id)}
      >
        Read all of it
      </Button>
    </section>
  );
}

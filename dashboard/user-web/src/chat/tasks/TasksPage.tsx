import { Empty, PageTitle } from "@/components/PageTitle";
import { useRoom } from "@/lib/room";
import type { WorkItem } from "@api/chat/types";
import { type ReactNode, useMemo } from "react";
import { Chips } from "../parts/Chips";
import { Pager } from "../parts/Pager";
import { useIsClosed } from "../state/closing";
import { useKept } from "../state/kept";
import { nameOf } from "../state/names";
import { useSession } from "../state/session";
import { NewTask } from "./NewTask";
import { TaskTile } from "./TaskTile";
import { WorkTile } from "./WorkTile";
import { WorkingNow } from "./WorkingNow";
import { useBeside } from "./beside";
import { groupWork } from "./group";
import { useWorking } from "./useWorking";
import { isRunning } from "./words";

type Tile = { id: string; tile: ReactNode };
type Lists = Record<"yours" | "agents" | "closed", Tile[]>;
type Kind = "working" | keyof Lists;

const NOTHING: Record<keyof Lists, string> = {
  yours: "None open. Try one for a trip, an email you have to write, or a spreadsheet.",
  agents: "Nothing yet. Edmund sends agents off for bigger jobs, like comparing prices.",
  closed: "",
};

/** The windows they opened for one thing each, and beside those what agents do for Edmund. */
export default function TasksPage() {
  const room = useRoom();
  const lists = useLists();
  const { running } = useWorking();
  // Where there is room in the margin, what is being done stands there on every page.
  const working = useBeside().at === "away" ? running : 0;
  const kinds: Array<{ value: Kind; label: string; count: number }> = [
    { value: "yours", label: "Yours", count: lists.yours.length },
    { value: "working", label: "Working", count: working },
    { value: "agents", label: "Done", count: lists.agents.length },
    { value: "closed", label: "Closed", count: lists.closed.length },
  ];
  const offered = kinds.filter(
    ({ value: k, count }) => count > 0 || k === "yours" || k === "agents",
  );
  // It opens on the first of them with anything in it, and stays there while they look.
  const first = offered.find((k) => k.count > 0)?.value ?? "yours";
  const [picked, setKind] = useKept<Kind>("tasks/kind", first);
  const kind = offered.some((k) => k.value === picked) ? picked : "yours";
  return (
    <>
      <PageTitle
        title="Tasks"
        lede="One-off things, kept apart from the conversation."
        aside={<NewTask />}
      />
      <Chips value={kind} onChange={setKind} options={offered} />
      {kind === "working" ? (
        <div className="working-here">
          <WorkingNow />
        </div>
      ) : lists[kind].length > 0 ? (
        <Pager
          key={kind}
          name={`tasks/${kind}`}
          items={lists[kind]}
          idOf={(t) => t.id}
          width={17.5}
          height={room ? 8.75 : 6.125}
        >
          {(t) => t.tile}
        </Pager>
      ) : (
        <Empty>{NOTHING[kind]}</Empty>
      )}
    </>
  );
}

function useLists(): Lists {
  const tasks = useSession((s) => s.tasks);
  const work = useSession((s) => s.work);
  const topics = useSession((s) => s.topics.items);
  const isClosed = useIsClosed();
  return useMemo(() => {
    const own = (closed: boolean) =>
      tasks
        .filter((t) => t.closed === closed)
        .map((t): Tile => ({ id: t.id, tile: <TaskTile task={t} /> }));
    // A job is done when all on it are. Until then it is at the side, with those who are.
    const going = new Set(work.flatMap((w) => (w.team?.title && isRunning(w) ? [w.team.id] : [])));
    const isDone = (w: WorkItem) => !isRunning(w) && !going.has(w.team?.id ?? "");
    const done = (closed: boolean) =>
      groupWork(work, topics, (w) => isDone(w) && isClosed(nameOf.agent(w.id)) === closed).map(
        (w): Tile => ({ id: w.id, tile: <WorkTile work={w} closed={closed} /> }),
      );
    return {
      yours: own(false),
      agents: done(false),
      closed: [...own(true), ...done(true)],
    };
  }, [tasks, work, topics, isClosed]);
}

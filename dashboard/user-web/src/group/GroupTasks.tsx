import { Empty, PageTitle } from "@/components/PageTitle";
import { useMemo } from "react";
import { Group } from "../chat/parts/Group";
import { useSession } from "../chat/state/session";
import { TaskRow } from "../chat/tasks/TaskRow";
import { WorkingGroup } from "../chat/tasks/WorkingGroup";
import { asOne, eachWork } from "../chat/tasks/group";
import { isRunning, placeOfWork } from "../chat/tasks/words";
import { IN_GROUP, NotHere } from "../chat/thread/ReadOnly";

/** Everything Edmund is doing for the group, and what he has done. */
export function GroupTasks() {
  const work = useSession((s) => s.work);
  const name = useSession((s) => s.group?.name);
  const [going, over] = useMemo(() => {
    const all = eachWork(work).map((w) => ({ work: w, one: asOne(w) }));
    return [all.filter((w) => isRunning(w.one)), all.filter((w) => !isRunning(w.one))];
  }, [work]);
  return (
    <section className="group-tasks">
      <PageTitle
        title="Tasks"
        lede={name ? `What Edmund is doing for ${name}.` : "What Edmund is doing for the group."}
      />
      {going.length > 0 ? (
        <div className="working-here">
          {going.map((w) => (
            <WorkingGroup key={w.work.id} work={w.work} />
          ))}
        </div>
      ) : null}
      {over.length > 0 ? (
        <Group title="Done" items={over}>
          {({ work: w, one }) => (
            <TaskRow key={w.id} item={one} brief={one.kind === "step"} opens={placeOfWork(w)} />
          )}
        </Group>
      ) : null}
      {work.length === 0 ? (
        <Empty>Nothing yet. When Edmund sends agents off for the group, they are here.</Empty>
      ) : null}
      <div className="read-only">
        <NotHere why={IN_GROUP} />
      </div>
    </section>
  );
}

import { useEffect, useMemo, useRef } from "react";
import { loadOlder } from "../state/actions";
import { useTaskId, useThread } from "../state/in-task";
import { rowsOf } from "../state/layout";
import { usePlace } from "../state/place";
import { type Session, useSession } from "../state/session";
import { isRunning } from "../tasks/words";
import { MessageList } from "./MessageList";
import { Now } from "./Now";

/** A task is one thing already. */
const NO_TOPICS: Session["topics"]["items"] = [];

/**
 * The whole conversation, or all of one task, with what he did in its place
 * among what was said. What agents are doing now stands at the side (tasks/),
 * and takes its place here when it is finished.
 */
export function Conversation() {
  const { messages, pending, turn, turns, before } = useThread();
  const work = useSession((s) => s.work);
  const task = useTaskId();
  const topics = useSession((s) => (task === null ? s.topics.items : NO_TOPICS));
  const came = usePlace((s) => (task === null ? s.came : undefined));
  const steps = turn?.steps;
  // Text arrives many times a second; only what is laid out here counts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `steps` stands for `turn`
  const rows = useMemo(() => {
    const done = work.filter((w) => !isRunning(w) && w.task === task);
    return rowsOf(messages, { pending, topics, work: done, turns, turn });
  }, [messages, pending, topics, work, task, turns, steps]);
  return (
    <MessageList
      rows={rows}
      busy={turn !== null}
      came={came}
      before={before ? <Older key={before} /> : null}
      after={<Now />}
    />
  );
}

/** Asks for the page before, a little ahead of being scrolled to. */
function Older() {
  const task = useTaskId();
  const mark = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const watch = new IntersectionObserver(
      ([seen]) => seen?.isIntersecting && void loadOlder(task),
      {
        rootMargin: "1200px 0px 0px 0px",
        root: mark.current?.closest("[role=region], [data-slot=message-scroller-viewport]"),
      },
    );
    if (mark.current) watch.observe(mark.current);
    return () => watch.disconnect();
  }, [task]);
  return (
    <div ref={mark} className="flex h-10 items-center justify-center">
      <span className="spinner" />
      <span className="sr-only">Loading earlier messages</span>
    </div>
  );
}

import { Liquid, type LiquidHandle } from "@/components/Liquid";
import { rideWhole } from "@/lib/riders";
import type { LibraryItem, Scheduled } from "@api/chat/types";
import { useLayoutEffect, useMemo, useRef } from "react";
import { upcoming } from "../reminders/upcoming";
import { useIsClosed } from "../state/closing";
import { useResource } from "../state/resource";
import { useSession } from "../state/session";
import { AreaIcon } from "../topics/AreaIcon";
import { sayNext } from "../topics/SayNext";
import { toPickUp } from "../topics/words";
import { GlanceTile } from "./GlanceTile";
import { type Glance, glances } from "./glances";
import { firstName, greeting, today } from "./words";

const SUGGESTIONS = 3;

/** Where the day starts: what matters now, all of it in view, over the field to write in. */
export function Home() {
  const name = useSession((s) => s.name);
  const shown = useGlances();
  const page = useRef<HTMLDivElement>(null);
  const ready = shown !== null;
  useLayoutEffect(() => (ready && page.current ? rideWhole(page.current) : undefined), [ready]);
  // It comes in whole: a page that fills in piece by piece moves under the reader.
  if (!shown) return null;
  return (
    <div ref={page} className="home arrive">
      <header data-words="">
        <h1>
          {greeting(new Date().getHours())}, {firstName(name)}
        </h1>
        <p>{today()}</p>
      </header>
      {shown.length > 0 ? <Board shown={shown} /> : null}
      <Suggestions />
    </div>
  );
}

/** Null until the first answers are in. What could not be read is left out. */
function useGlances(): Glance[] | null {
  const topics = useSession((s) => s.topics.items);
  const tasks = useSession((s) => s.tasks);
  const work = useSession((s) => s.work);
  const isClosed = useIsClosed();
  const messages = useSession((s) => s.thread.messages);
  const jobs = useResource<{ items: Scheduled[] }>("/schedules");
  const files = useResource<{ items: LibraryItem[] }>("/library");
  const ready = (jobs.data ?? jobs.error) !== null && (files.data ?? files.error) !== null;
  return useMemo(
    () =>
      ready
        ? glances({
            topics,
            tasks,
            work,
            messages,
            files: files.data?.items ?? [],
            reminders: upcoming(jobs.data?.items ?? []),
            isClosed,
          })
        : null,
    [ready, topics, tasks, work, isClosed, messages, files.data, jobs.data],
  );
}

function Board({ shown }: { shown: Glance[] }) {
  const glass = useRef<LiquidHandle>(null);
  return (
    <Liquid ref={glass} className="board" tour="now">
      {shown.map((g) => (
        <GlanceTile
          key={g.id}
          glance={g}
          onTouch={(e) => glass.current?.touchAt(e.clientX, e.clientY)}
        />
      ))}
    </Liquid>
  );
}

/** What they might say next, one press from the field below. */
function Suggestions() {
  const topics = useSession((s) => s.topics.items);
  const ready = toPickUp(
    topics.filter((t) => t.next),
    SUGGESTIONS,
  );
  if (ready.length === 0) return null;
  return (
    <div className="suggestions">
      {ready.map((t) => (
        <button key={t.id} type="button" onClick={() => sayNext(t)} title={`About ${t.title}`}>
          <AreaIcon area={t.area} />
          {t.next}
        </button>
      ))}
    </div>
  );
}

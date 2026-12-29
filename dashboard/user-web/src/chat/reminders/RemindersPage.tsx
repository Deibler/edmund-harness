import { Empty, PageTitle } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import type { Scheduled } from "@api/chat/types";
import { PlusIcon } from "lucide-react";
import { Loaded } from "../parts/Loaded";
import { Pager } from "../parts/Pager";
import { write } from "../state/draft";
import { DayMark } from "./DayMark";
import { type Reminder, dayOf, timeOf, upcoming } from "./upcoming";

/** An agenda: what is to come, in order, with the days down its side. */
export default function RemindersPage() {
  return (
    <>
      <PageTitle
        title="Reminders"
        lede="What Edmund will remind you of, or do on his own."
        aside={
          <Button
            variant="outline"
            size="lg"
            className="rounded-full pr-5 pl-4"
            onClick={() => write({ text: "Remind me to " })}
          >
            <PlusIcon /> New reminder
          </Button>
        }
      />
      <Loaded<{ items: Scheduled[] }> from="/schedules">
        {({ items }) => {
          const next = upcoming(items);
          return next.length === 0 ? <Empty>Nothing is set.</Empty> : <Agenda reminders={next} />;
        }}
      </Loaded>
    </>
  );
}

function Agenda({ reminders }: { reminders: Reminder[] }) {
  return (
    <Pager
      name="reminders"
      className="ruled"
      items={reminders.map((r, i) => ({
        r,
        begins: i === 0 || dayOf(r) !== dayOf(reminders[i - 1]!),
      }))}
      idOf={({ r }) => r.id}
      width={26}
      height={4.75}
      gap={0}
      most={2}
      down
    >
      {({ r, begins }) => <Entry reminder={r} begins={begins} />}
    </Pager>
  );
}

/** One thing to come. The first of each day carries the leaf of the calendar. */
function Entry({ reminder: r, begins }: { reminder: Reminder; begins: boolean }) {
  return (
    <button
      type="button"
      className="agenda-entry"
      onClick={() => write({ text: `Change my reminder "${r.title}": ` })}
    >
      {begins && !r.paused ? <DayMark ms={r.atMs} /> : <span className="day-mark" data-empty="" />}
      <span className="agenda-what">
        <strong>{r.title}</strong>
        <span>{r.line}</span>
      </span>
      <span className="agenda-when tnum">
        <span className="sr-only">{dayOf(r)}, </span>
        <span>{r.paused ? "Paused" : timeOf(r)}</span>
        {r.repeats ? <small>{r.repeats}</small> : null}
      </span>
    </button>
  );
}

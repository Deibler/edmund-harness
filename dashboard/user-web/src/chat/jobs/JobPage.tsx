import { Empty } from "@/components/PageTitle";
import { Button } from "@/components/ui/button";
import { plural } from "@/lib/format";
import { lasted } from "@/lib/time";
import type { JobPage as Job, JobHelper } from "@api/chat/types";
import { LayersIcon } from "lucide-react";
import { Choice } from "../parts/Choice";
import { CloseThis } from "../parts/Close";
import { useIsClosed } from "../state/closing";
import { write } from "../state/draft";
import { useKept } from "../state/kept";
import { nameOf } from "../state/names";
import { useNow } from "../state/now";
import { swap } from "../state/place";
import { useSession } from "../state/session";
import AgentPage from "../tasks/AgentPage";
import { statusAndWhen } from "../tasks/words";
import { IN_GROUP, NotHere } from "../thread/ReadOnly";
import { ThreadHead } from "../thread/ThreadHead";
import { AreaIcon } from "../topics/AreaIcon";
import { Channel } from "./Channel";
import { HelperThread } from "./HelperThread";
import { JobField } from "./JobField";
import { StopThis } from "./StopThis";
import { Team } from "./Team";
import { kindsIn } from "./entries";
import { useJob, useJobOf } from "./useJob";
import { KINDS, type Kind, hasBegun, isOver, isWaiting } from "./words";

/** A job, or one helper on it. An agent from before there were jobs has a page of its own. */
export default function JobPage({ job, helper = null }: { job?: string; helper?: string | null }) {
  const on = useJobOf(job ? null : helper);
  const id = job ?? on.job;
  if (id) return <OnJob key={id} id={id} picked={helper} />;
  if (id === null && helper) return <AgentPage id={helper} />;
  return on.error ? <Empty>{on.error}</Empty> : null;
}

/**
 * The team Edmund sent off, what they say to each other, and what each of them
 * is doing: watched while it goes on, and afterwards the record of it.
 */
function OnJob({ id, picked }: { id: string; picked: string | null }) {
  const { job, error, again } = useJob(id);
  const group = useSession((s) => s.group);
  const [only, setOnly] = useKept<Kind>(`job/${id}/kind`, "all");
  if (!job) return error ? <Empty>{error}</Empty> : null;
  const { helpers, full } = job;
  const many = helpers.length > 1;
  const helper = many ? helpers.find((h) => h.id === picked) : helpers[0];
  const running = job.endedMs === null;
  const pick = (to: string | null) => (to ? swap("agent", to) : swap("job", id));
  const kinds = helper ? [] : kindsIn(job.lines);
  const stoppable = running && !(many && helper && isOver(helper));
  return (
    <section className="read-only">
      <ThreadHead
        icon={<Icon job={id} />}
        title={job.title}
        line={<Line job={job} onPick={pick} />}
        actions={
          group ? null : stoppable ? (
            <StopThis job={job} helper={many ? helper : undefined} onStopped={again} />
          ) : running ? null : (
            <CloseIt job={job} />
          )
        }
      />
      {many && hasBegun(job) ? <Team job={job} picked={helper} onPick={pick} /> : null}
      {kinds.length > 0 ? (
        <div className="job-kinds">
          <Choice
            label="Show"
            value={only}
            onChange={setOnly}
            options={kinds.map((k) => ({ value: k, label: KINDS[k].label }))}
          />
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col">
        {helper ? (
          <HelperThread key={helper.id} job={job} helper={helper} />
        ) : (
          <Channel job={job} only={kinds.includes(only) ? only : "all"} onPick={pick} />
        )}
      </div>
      {group ? (
        <NotHere why={IN_GROUP} />
      ) : running && full ? (
        <JobField job={id} onSaid={again} />
      ) : (
        <Ask job={job} />
      )}
    </section>
  );
}

function Icon({ job }: { job: string }) {
  const area = useSession((s) => {
    const topic = s.work.find((w) => w.team?.id === job && w.topicId)?.topicId;
    return s.topics.items.find((t) => t.id === topic)?.area;
  });
  return area ? <AreaIcon area={area} /> : <LayersIcon />;
}

/** How it stands, and whether somebody waits for an answer. */
function Line({ job, onPick }: { job: Job; onPick: (helper: string) => void }) {
  const { helpers, startedMs, endedMs } = job;
  const now = useNow(endedMs === null);
  const waiting = helpers.filter((h) => !isOver(h) && isWaiting(h));
  if (endedMs !== null) return statusAndWhen(job, now);
  if (waiting.length === 0) {
    return `${plural(helpers.length, "agent")} · ${lasted(now - startedMs)}`;
  }
  return (
    <button type="button" className="note" data-waiting onClick={() => onPick(waiting[0]!.id)}>
      {waitingFor(waiting)}
    </button>
  );
}

const waitingFor = ([first, ...more]: JobHelper[]) =>
  more.length === 0
    ? `${first!.name} is waiting for an answer`
    : `${more.length + 1} are waiting for an answer`;

function CloseIt({ job: { title, helpers } }: { job: Job }) {
  const isClosed = useIsClosed();
  const things = helpers.map((h) => nameOf.agent(h.id));
  return <CloseThis title={title} what={{ things }} closed={things.every(isClosed)} />;
}

function Ask({ job: { id, title, task, endedMs } }: { job: Job }) {
  return (
    <NotHere why={endedMs === null ? "Edmund talks to them for you." : "This job is over."}>
      <Button
        variant="outline"
        size="lg"
        className="rounded-full px-5"
        onClick={() => write({ about: { kind: "job", id, title }, task })}
      >
        Ask Edmund about it
      </Button>
    </NotHere>
  );
}

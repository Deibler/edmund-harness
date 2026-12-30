import { fmtTime } from "@/lib/format";
import { TZ, dayAndTime } from "@/lib/time";
import type { JobHelper, JobLine, JobPage } from "@api/chat/types";
import { memo, useMemo } from "react";
import { useSession } from "../state/session";
import { show } from "../state/ui";
import { ThreadView } from "../thread/ThreadView";
import { Edmund, Face } from "./Face";
import { Result } from "./Result";
import { Said } from "./Said";
import { Scene } from "./Scene";
import { type Entry, RESULT, channelOf } from "./entries";
import type { Kind } from "./words";

/** What everyone on a job says to each other, under how they were sent off. */
export function Channel({
  job,
  only,
  onPick,
}: { job: JobPage; only: Kind; onPick: (helper: string) => void }) {
  const entries = useMemo(() => channelOf(job, only), [job, only]);
  const running = job.endedMs === null;
  return (
    <ThreadView
      key={`${running}/${only}`}
      items={entries}
      busy={running}
      watching
      openAt={!running && only === "all" ? RESULT : undefined}
    >
      {(e) => <Row entry={e} job={job} onPick={onPick} />}
    </ThreadView>
  );
}

function Row({
  entry: e,
  job,
  onPick,
}: { entry: Entry; job: JobPage; onPick: (helper: string) => void }) {
  switch (e.kind) {
    case "result":
      return <Result job={job} />;
    case "how":
      return (
        <div className="ended">
          <h2>How they got there</h2>
        </div>
      );
    case "scene":
      return (
        <>
          <Asked job={job} />
          <Scene job={job} onPick={onPick} />
        </>
      );
    case "line":
      return <Line {...e} helpers={job.helpers} onPick={onPick} />;
  }
}

/** The way back to where they asked for it. */
function Asked({ job: { task, startedMs } }: { job: JobPage }) {
  const group = useSession((s) => s.group);
  if (group) return <p className="job-event">Asked in the group · {dayAndTime(startedMs)}</p>;
  const open = () => (task ? show("task", task) : show("moment", String(startedMs)));
  return (
    <p className="job-event">
      <button type="button" onClick={open}>
        From your {task ? "task" : "conversation"} · {dayAndTime(startedMs)}
      </button>
    </p>
  );
}

type LineProps = {
  line: JobLine;
  joined: boolean;
  about: JobLine | null;
  helpers: readonly JobHelper[];
  onPick: (helper: string) => void;
};

const Line = memo(
  function Line({ line: l, joined, about, helpers, onPick }: LineProps) {
    if (l.from === null) return <p className="job-event">{l.text}</p>;
    const nameOf = (id: string | null) =>
      ({ edmund: "Edmund", you: "You" })[id ?? ""] ?? helpers.find((h) => h.id === id)?.name ?? "";
    const helper = helpers.find((h) => h.id === l.from);
    const to = nameOf(l.to);
    return (
      <article
        className="post"
        data-joined={joined || undefined}
        data-from={helper ? undefined : l.from}
      >
        {joined ? null : (
          <>
            {helper ? <Face helper={helper} /> : l.from === "you" ? null : <Edmund />}
            <header>
              <strong>{nameOf(l.from)}</strong> {didOf(l, to)}
              <time dateTime={new Date(l.at).toISOString()}>{fmtTime(l.at, TZ)}</time>
            </header>
          </>
        )}
        <div className="post-body">
          {about ? (
            <blockquote>
              <strong>{nameOf(about.from)}</strong> {about.text}
            </blockquote>
          ) : null}
          <Said line={l} />
          {l.kind === "result" && l.text.endsWith("…") ? (
            <button type="button" className="post-more" onClick={() => onPick(l.from!)}>
              Read all of it
            </button>
          ) : null}
        </div>
      </article>
    );
  },
  (a, b) =>
    a.joined === b.joined &&
    a.about?.id === b.about?.id &&
    a.helpers.length === b.helpers.length &&
    JSON.stringify(a.line) === JSON.stringify(b.line),
);

/** What they did by saying it, where that is not just to say it. */
function didOf(l: JobLine, to: string): string {
  switch (l.kind) {
    case "redirect":
      return `changed what ${to} is to do`;
    case "decision":
      return "decided";
    case "result":
      return "finished";
    case "stuck":
      return "is stuck";
    default:
      return to ? `to ${to}` : "";
  }
}

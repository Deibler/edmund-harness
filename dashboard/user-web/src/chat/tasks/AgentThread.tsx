import { CopyButton } from "@/components/CopyButton";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Message, MessageContent } from "@/components/ui/message";
import { copyShown } from "@/lib/copy";
import { fmtTime } from "@/lib/format";
import { TZ, dayAndTime } from "@/lib/time";
import type { AgentPage, JobLine, WorkItem } from "@api/chat/types";
import { type ReactNode, memo, useMemo, useRef } from "react";
import { Said } from "../jobs/Said";
import { Folded } from "../parts/Folded";
import { WorkSteps } from "../thread/Steps";
import { ThreadView } from "../thread/ThreadView";
import { Written } from "../thread/Written";
import { useRecord } from "./useRecord";
import { isRunning } from "./words";
import { ENDED, type Entry, agentLog, amongSteps } from "./work-log";

/**
 * An agent's work, read like the conversation. Here Edmund is the one who asks:
 * what he told it is in a bubble at the right, and what it said and did is on
 * the page. One that is over is opened at what came of it.
 */
export function AgentThread({
  item,
  thread,
  among = NOTHING,
  before = `${dayAndTime(item.startedMs)} · Edmund sent it off`,
  doing = THINKING,
  quietSince = null,
}: {
  item: WorkItem;
  thread: AgentPage;
  /** What was said on its job, by it and to it. */
  among?: readonly JobLine[];
  /** Where it came from. */
  before?: ReactNode;
  /** What it is at, when no step of it says so. */
  doing?: ReactNode;
  /** When it was last heard from, if that is a while ago. */
  quietSince?: number | null;
}) {
  const running = isRunning(item);
  const record = useRecord(item.id, running);
  const log = useMemo(
    () => (record ? agentLog(item, thread, amongSteps(record, among), quietSince) : []),
    [item, thread, record, among, quietSince],
  );
  if (!record) return null;
  const last = log.at(-1);
  const stepping = last?.kind === "did" && last.endedMs === null;
  const only = log.filter((e) => e.kind === "did").length === 1;
  return (
    <ThreadView
      // Over, it is read from where it ended, and no longer followed.
      key={running ? "at work" : "over"}
      items={log}
      busy={running}
      watching
      openAt={running ? undefined : ENDED}
      before={
        <p className="pt-4 text-center text-xs text-pretty text-muted-foreground">{before}</p>
      }
      after={running && !stepping ? <p className="agent-thinking">{doing}</p> : null}
    >
      {(e) => <Row entry={e} open={only || (running && e === last)} />}
    </ThreadView>
  );
}

const NOTHING: readonly JobLine[] = [];
const THINKING = (
  <>
    <span className="spinner" /> Thinking
  </>
);

const Row = memo(function Row({ entry: e, open }: { entry: Entry; open: boolean }) {
  switch (e.kind) {
    case "did":
      return (
        <div className="pt-1.5">
          <WorkSteps {...e} id={e.key} open={open} />
        </div>
      );
    case "said":
      return <Written text={e.text} className="pt-6 text-[0.9375rem] leading-relaxed" />;
    case "told":
      return <Told who="Edmund" text={e.text} atMs={e.atMs} />;
    case "post":
      return <Posted line={e.line} />;
    case "ended":
      return (
        <div className="ended">
          <h2>{e.how}</h2>
          {e.text ? <p className="standing">{e.text}</p> : null}
        </div>
      );
    case "report":
      return <Report text={e.text} />;
  }
});

/** Said on its job. What it was told stands where Edmund's words to it do. */
function Posted({ line }: { line: JobLine }) {
  const who = { edmund: "Edmund", you: "You" }[line.from ?? ""];
  if (!who) {
    return (
      <div className="pt-6 text-[0.9375rem] leading-relaxed">
        <Said line={line} />
      </div>
    );
  }
  const did = line.kind === "redirect" ? `${who} changed what it is to do` : who;
  return <Told who={did} text={line.text} why={line.more} atMs={line.at} />;
}

function Told({
  who,
  text,
  why,
  atMs,
}: { who: string; text: string; why?: string | null; atMs: number }) {
  return (
    <Message align="end" className="pt-6 text-[0.9375rem]">
      <MessageContent className="gap-1.5">
        <p className="self-end text-xs text-muted-foreground">
          {who}, {fmtTime(atMs, TZ)}
        </p>
        <Bubble variant="secondary" className="max-w-[85%]">
          <BubbleContent className="rounded-2xl px-4 py-2.5 text-[0.9375rem]">
            <Folded>
              <Written text={text} />
            </Folded>
          </BubbleContent>
        </Bubble>
        {why ? <p className="max-w-[85%] self-end text-xs text-muted-foreground">{why}</p> : null}
      </MessageContent>
    </Message>
  );
}

/** What it wrote for Edmund when it was done. */
export function Report({ text }: { text: string }) {
  const words = useRef<HTMLDivElement>(null);
  const copy = async () => {
    if (words.current) await copyShown(words.current);
  };
  return (
    <div className="pt-4">
      <div ref={words}>
        <Written text={text} className="text-[0.9375rem] leading-relaxed" />
      </div>
      <CopyButton words copy={copy} className="mt-2 -ml-2.5" />
    </div>
  );
}

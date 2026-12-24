import { CopyButton } from "@/components/CopyButton";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Message, MessageContent } from "@/components/ui/message";
import { copyShown } from "@/lib/copy";
import { fmtTime } from "@/lib/format";
import { TZ, dayAndTime } from "@/lib/time";
import type { AgentPage, WorkItem } from "@api/chat/types";
import { memo, useMemo, useRef } from "react";
import { Folded } from "../parts/Folded";
import { WorkSteps } from "../thread/Steps";
import { ThreadView } from "../thread/ThreadView";
import { Written } from "../thread/Written";
import { useRecord } from "./useRecord";
import { isRunning } from "./words";
import { ENDED, type Entry, agentLog } from "./work-log";

/**
 * An agent's work, read like the conversation. Here Edmund is the one who asks:
 * what he told it is in a bubble at the right, and what it said and did is on
 * the page. One that is over is opened at what came of it.
 */
export function AgentThread({ item, thread }: { item: WorkItem; thread: AgentPage }) {
  const running = isRunning(item);
  const record = useRecord(item.id, running);
  const log = useMemo(() => (record ? agentLog(item, thread, record) : []), [item, thread, record]);
  if (!record) return null;
  const last = log.at(-1);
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
        <p className="pt-4 text-center text-xs text-muted-foreground">
          {dayAndTime(item.startedMs)} · Edmund sent it off
        </p>
      }
      after={
        running && last?.kind !== "did" ? (
          <p className="agent-thinking">
            <span className="spinner" /> Thinking
          </p>
        ) : null
      }
    >
      {(e) => <Row entry={e} open={only || (running && e === last)} />}
    </ThreadView>
  );
}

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
      return <Told text={e.text} atMs={e.atMs} />;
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

function Told({ text, atMs }: { text: string; atMs: number }) {
  return (
    <Message align="end" className="pt-6 text-[0.9375rem]">
      <MessageContent className="gap-1.5">
        <p className="self-end text-xs text-muted-foreground">Edmund, {fmtTime(atMs, TZ)}</p>
        <Bubble variant="secondary" className="max-w-[85%]">
          <BubbleContent className="rounded-2xl px-4 py-2.5 text-[0.9375rem]">
            <Folded>
              <Written text={text} />
            </Folded>
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}

/** What it wrote for Edmund when it was done. */
function Report({ text }: { text: string }) {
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

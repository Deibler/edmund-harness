import { CopyButton } from "@/components/CopyButton";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Message, MessageContent, MessageFooter } from "@/components/ui/message";
import { copyShown } from "@/lib/copy";
import { fmtTime } from "@/lib/format";
import { TZ, dayAndTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { ChatMessage, Topic, WorkItem } from "@api/chat/types";
import { type RefObject, memo, useRef } from "react";
import { MessageFiles } from "../files/MessageFiles";
import { discard, resend } from "../state/actions";
import type { Row } from "../state/layout";
import type { Stretch } from "../state/order";
import type { Pending } from "../state/thread";
import { show } from "../state/ui";
import { TaskCard } from "../tasks/TaskCard";
import { AreaIcon } from "../topics/AreaIcon";
import { PlainText } from "./PlainText";
import { Worked } from "./Steps";
import { Written } from "./Written";

const PLACE = { messages: "Messages", website: "Website" } as const;

/** Centred over a stretch of the thread: what it is about, when it was, and where. */
function Heading({ row: { message: m, heading, moved, topic } }: { row: Row }) {
  if (!heading && !topic) return null;
  return (
    <div className="flex flex-col items-center gap-2 pt-9 text-xs text-muted-foreground select-none">
      {topic ? <TopicLabel topic={topic} /> : null}
      {heading ? (
        <span>
          {dayAndTime(m.atMs)}
          {moved ? ` · ${PLACE[m.medium]}` : null}
        </span>
      ) : null}
    </div>
  );
}

/** One message: the person's in a bubble at the right, Edmund's as text on the page. */
export const MessageRow = memo(
  function MessageRow({ row }: { row: Row }) {
    const { message: m, joined, last, pending, above, below } = row;
    const words = useRef<HTMLDivElement>(null);
    return (
      <>
        <Heading row={row} />
        <Message
          align={m.from === "you" ? "end" : "start"}
          className={cn("text-[0.9375rem]", joined ? "pt-1.5" : "pt-6", pending && "arrive")}
        >
          <MessageContent className="relative gap-1">
            {above ? <Worked stretch={above} /> : null}
            {m.replyTo ? <Quoted {...m.replyTo} /> : null}
            {m.from === "you" && m.about && m.about.kind !== "topic" ? (
              <About {...m.about} />
            ) : null}
            <MessageFiles files={m.files} />
            <div ref={words} className="contents">
              <Words message={m} faded={pending?.state === "failed"} />
            </div>
            <Reactions message={m} />
            {pending ? (
              <OnItsWay message={pending} />
            ) : last || isWork(m) ? (
              <Footer message={m} words={words} />
            ) : null}
          </MessageContent>
        </Message>
        {below ? (
          <div className="pt-1.5">
            <Worked stretch={below} />
          </div>
        ) : null}
        <TaskCard items={row.tasks} />
      </>
    );
  },
  (a, b) =>
    sameStretch(a.row.above, b.row.above) &&
    sameStretch(a.row.below, b.row.below) &&
    a.row.message.id === b.row.message.id &&
    (a.row.message === b.row.message || a.row.pending !== undefined) &&
    a.row.pending === b.row.pending &&
    a.row.heading === b.row.heading &&
    a.row.moved === b.row.moved &&
    a.row.topic === b.row.topic &&
    sameTasks(a.row.tasks, b.row.tasks) &&
    a.row.joined === b.row.joined &&
    a.row.last === b.row.last,
);

const sameStretch = (a?: Stretch, b?: Stretch) =>
  a?.key === b?.key && a?.steps.length === b?.steps.length && a?.endedMs === b?.endedMs;

const sameTasks = (a: WorkItem[], b: WorkItem[]) =>
  a.length === b.length && a.every((t, i) => t.id === b[i]?.id && t.status === b[i]?.status);

/** Where the talk turns to a topic. It opens everything said about it. */
function TopicLabel({ topic }: { topic: Topic }) {
  return (
    <button type="button" className="topic-label" onClick={() => show("topic", topic.id)}>
      <AreaIcon area={topic.area} />
      {topic.title}
    </button>
  );
}

function Words({ message: m, faded }: { message: ChatMessage; faded: boolean }) {
  if (!m.text) return null;
  if (m.from === "edmund") {
    return (
      <div className="leading-relaxed">
        {m.format === "markdown" ? <Written text={m.text} /> : <PlainText text={m.text} />}
      </div>
    );
  }
  return (
    <Bubble variant="secondary" className={cn("max-w-[85%]", faded && "opacity-60")}>
      <BubbleContent className="rounded-2xl px-4 py-2.5 text-[0.9375rem]">
        <PlainText text={m.text} />
      </BubbleContent>
    </Bubble>
  );
}

/** Written from the page of an agent or a job. */
function About({ kind, id, title }: NonNullable<ChatMessage["about"]>) {
  return (
    <button
      type="button"
      onClick={() => show(kind, id)}
      className="text-xs text-muted-foreground hover:text-foreground"
    >
      About {title}
    </button>
  );
}

function Quoted({ from, text }: NonNullable<ChatMessage["replyTo"]>) {
  return (
    <div className="line-clamp-2 max-w-[85%] border-l-2 border-border pl-3 text-[0.8125rem] text-muted-foreground">
      <span className="font-medium">{from === "you" ? "You" : "Edmund"}</span> {text}
    </div>
  );
}

function Reactions({ message: m }: { message: ChatMessage }) {
  if (m.reactions.length === 0) return null;
  return (
    <div className="flex gap-1">
      {m.reactions.map((r, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: two people can leave the same one
          key={i}
          className="rounded-full bg-muted px-2 py-0.5 text-xs ring-1 ring-border"
        >
          {r.label}
        </span>
      ))}
    </div>
  );
}

/** In the gap under a message, so showing it moves nothing. */
const FOOTER = "absolute top-full h-6 gap-1 px-0 font-normal whitespace-nowrap";

/** Only while the message is pointed at. */
const ON_POINT =
  "opacity-0 transition-opacity duration-(--quick) group-focus-within/message:opacity-100 group-hover/message:opacity-100 pointer-coarse:hidden";

/** Something to use, not just an answer: its Copy button is always there. */
const LONG = 240;
const isWork = ({ from, text }: ChatMessage) =>
  // A draft in it has a button of its own.
  from === "edmund" && text.length > LONG && !text.includes("```email");

/** The time and a way to copy. Under short talk only while it is pointed at. */
function Footer({
  message: m,
  words,
}: { message: ChatMessage; words: RefObject<HTMLDivElement | null> }) {
  const copy = async () => {
    const said = words.current?.firstElementChild as HTMLElement | null;
    if (said) await copyShown(said);
  };
  const at = new Date(m.atMs).toISOString();
  if (isWork(m)) {
    return (
      <MessageFooter className="gap-1 px-0 font-normal">
        <CopyButton copy={copy} label="Copy message" className="-ml-1.5 pointer-coarse:-ml-3" />
        <time dateTime={at} className={ON_POINT}>
          {fmtTime(m.atMs, TZ)}
        </time>
      </MessageFooter>
    );
  }
  return (
    <MessageFooter className={cn(FOOTER, ON_POINT)}>
      {m.text ? <CopyButton copy={copy} label="Copy message" className="-mx-1.5 size-6" /> : null}
      <time dateTime={at}>{fmtTime(m.atMs, TZ)}</time>
    </MessageFooter>
  );
}

/** In the footer's place until the message has arrived. */
function OnItsWay({ message: p }: { message: Pending }) {
  if (p.state !== "failed") {
    return p.state === "waiting" ? (
      <MessageFooter className={FOOTER}>Waiting to send</MessageFooter>
    ) : null;
  }
  return (
    <MessageFooter className="h-7 gap-1 px-0 font-normal">
      <span className="text-destructive">{p.error}</span>
      <Button variant="ghost" size="xs" onClick={() => resend(p)}>
        Try again
      </Button>
      <Button variant="ghost" size="xs" onClick={() => discard(p)}>
        Delete
      </Button>
    </MessageFooter>
  );
}

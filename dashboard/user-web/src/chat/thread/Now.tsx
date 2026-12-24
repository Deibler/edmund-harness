import { Message, MessageContent } from "@/components/ui/message";
import { cn } from "@/lib/utils";
import { closeMarks, useEvenly } from "@/lib/writing";
import type { LiveTurn } from "@api/chat/types";
import { useThread } from "../state/in-task";
import { useNow } from "../state/now";
import { workNow } from "../state/order";
import { writing } from "../state/thread";
import { Working } from "./Steps";
import { Written } from "./Written";

/** Between two things he says he pauses. Only a longer pause is said to be one. */
const PAUSE_MS = 2_000;

/** What is happening at this moment: the steps, and the reply as it is written. */
export function Now() {
  const thread = useThread();
  if (thread.turn) return <Turn turn={thread.turn} />;
  return thread.failed ? (
    <p className="arrive pt-2 text-sm text-destructive">
      Edmund could not finish that. Send it again, or ask him what happened.
    </p>
  ) : null;
}

function Turn({ turn }: { turn: LiveTurn }) {
  const thread = useThread();
  const { said, ...stretch } = workNow(thread.messages, turn);
  const text = writing(thread);
  const waited = useNow(said) - stretch.startedMs > PAUSE_MS;
  // While he writes, the words say so themselves.
  const working = stretch.steps.length > 0 || (!text && (!said || waited));
  if (!text && !working) return null;
  return (
    <Message
      // As far from the message above as the finished one will be, so nothing moves when it is.
      className={cn("arrive text-[0.9375rem]", said && !working ? "pt-1.5" : "pt-6")}
    >
      <MessageContent className="gap-1">
        {working ? <Working turn={turn} stretch={stretch} /> : null}
        {text ? <Writing text={text} /> : null}
      </MessageContent>
    </Message>
  );
}

function Writing({ text }: { text: string }) {
  return <Written text={closeMarks(useEvenly(text))} className="leading-relaxed" />;
}

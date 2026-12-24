import { plural } from "@/lib/format";
import { lasted } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { LiveStep, LiveTurn } from "@api/chat/types";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useNow } from "../state/now";
import type { Stretch } from "../state/order";

/** What he is doing, or did: one quiet line that opens into its steps. */

/** `on` is what it was done to: a search, a page, a file. */
export type Step = LiveStep & { on?: string | null };

/** The ones left open, which stay so when he is done and the line takes its place in the thread. */
const opened = new Set<string>();

/** So many are shown of work that is being watched. */
const LATEST = 3;

const sentence = (label: string) => label.charAt(0).toUpperCase() + label.slice(1);

function Folding({
  id,
  line,
  steps,
  running,
  start = false,
}: { id: string; line: ReactNode; steps: Step[]; running: boolean; start?: boolean }) {
  const [open, setOpen] = useState(() => start || opened.has(id));
  // Opened for them it shows where he is now. Pressed, it shows the whole way there.
  const [all, setAll] = useState(!start);
  const some = !all && steps.length > LATEST;
  const fold = () => {
    setAll(true);
    if (open && some) return;
    if (open) opened.delete(id);
    else opened.add(id);
    setOpen(!open);
  };
  const has = steps.length > 0;
  return (
    <div className="text-sm text-muted-foreground">
      <button
        type="button"
        disabled={!has}
        aria-expanded={has ? open : undefined}
        onClick={fold}
        className="steps-line"
      >
        {running ? <span className="spinner" /> : null}
        <span className="truncate">{line}</span>
        {has ? (
          <ChevronRightIcon
            className={cn(
              "size-3.5 transition-transform duration-(--calm) ease-(--ease)",
              open && !some && "rotate-90",
            )}
          />
        ) : null}
      </button>
      <div className="fold" data-open={open} inert={!open}>
        <StepList steps={some ? steps.slice(-LATEST) : steps} />
      </div>
    </div>
  );
}

function StepList({ steps }: { steps: Step[] }) {
  return (
    <ol className="space-y-1.5 py-1 text-[0.8125rem]">
      {steps.map((s) => (
        <li key={`${s.startedMs}-${s.label}`} className="flex items-center gap-2">
          {s.endedMs === null ? (
            <span className="spinner size-3!" />
          ) : (
            <CheckIcon className="size-3 shrink-0" />
          )}
          <span className="shrink-0">{sentence(s.label)}</span>
          {s.on ? <span className="truncate opacity-75">{s.on}</span> : null}
          {s.endedMs ? (
            <span className="tnum opacity-70">{lasted(s.endedMs - s.startedMs)}</span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/** What he did before he said this, or after. */
export function Worked({ stretch: { key, steps, startedMs, endedMs } }: { stretch: Stretch }) {
  const took = lasted((endedMs ?? startedMs) - startedMs);
  return <Folding id={key} running={false} steps={steps} line={`Worked for ${took}`} />;
}

/** What he is doing at this moment, counting. */
export function Working({ turn, stretch }: { turn: LiveTurn; stretch: Stretch }) {
  const elapsed = Math.max(0, useNow(true) - stretch.startedMs);
  const step = stretch.steps.at(-1);
  const now =
    step?.endedMs === null
      ? sentence(step.label)
      : turn.phase === "responding"
        ? "Writing"
        : "Thinking";
  return (
    <Folding
      id={stretch.key}
      running
      steps={stretch.steps}
      line={
        <>
          {now}
          {turn.replyTo === "messages" ? " · replying in Messages" : ""}
          {elapsed > 3_000 ? <span className="tnum opacity-70"> · {lasted(elapsed)}</span> : null}
        </>
      }
    />
  );
}

/** A stretch of an agent's work. The one going on is open, and stays so when it is over. */
export function WorkSteps({
  id,
  steps,
  startedMs,
  endedMs,
  open,
}: { id: string; steps: Step[]; startedMs: number; endedMs: number | null; open: boolean }) {
  const now = useNow(endedMs === null);
  const only = steps.length === 1 ? steps[0] : undefined;
  const what = only ? (
    <>
      {sentence(only.label)}
      {only.on ? <span className="opacity-75"> {only.on}</span> : null}
    </>
  ) : (
    plural(steps.length, "step")
  );
  return (
    <Folding
      id={id}
      start={open}
      running={endedMs === null}
      steps={only ? [] : steps}
      line={
        <>
          {what} · {lasted((endedMs ?? now) - startedMs)}
        </>
      }
    />
  );
}

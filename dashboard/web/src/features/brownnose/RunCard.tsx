import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import type { BnRunDto, BnRunStage } from "@api/types";
import { Link } from "react-router-dom";
import { Fold, SentMessages, ago, stopwatch } from "./parts";
import { useCancelQueued, useDismissRun, useNow, useSendNow } from "./useBrownNose";

type StepState = "done" | "active" | "stopped" | "todo";

const STEPS = ["Ghost prepares", "Queued", "Main model writes", "Sent"] as const;

/** Which of the four steps a stage is at, and how that step stands. */
function progress(stage: BnRunStage): { at: number; state: StepState } {
  switch (stage) {
    case "thinking":
      return { at: 0, state: "active" };
    case "blocked":
    case "said_no":
    case "failed":
      return { at: 0, state: "stopped" };
    case "queue_failed":
    case "cancelled":
    case "not_sent":
      return { at: 1, state: "stopped" };
    case "queued":
      return { at: 1, state: "active" };
    case "writing":
      return { at: 2, state: "active" };
    case "kept_quiet":
    case "send_failed":
      return { at: 2, state: "stopped" };
    case "sent":
      return { at: 3, state: "done" };
  }
}

function Steps({ stage }: { stage: BnRunStage }) {
  const p = progress(stage);
  return (
    <ol className="flex items-center gap-1.5 flex-wrap">
      {STEPS.map((name, i) => {
        const state: StepState = i < p.at ? "done" : i === p.at ? p.state : "todo";
        return (
          <li key={name} className="flex items-center gap-1.5">
            {i > 0 ? (
              <span
                className={cn("h-px w-5", state === "todo" ? "bg-border" : "bg-muted/60")}
                aria-hidden="true"
              />
            ) : null}
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs",
                state === "done" && "border-ok/40 bg-ok/10 text-ok",
                state === "active" && "border-accent bg-accent/15 text-fg",
                state === "stopped" && "border-warn/50 bg-warn/10 text-warn",
                state === "todo" && "border-border text-muted",
              )}
            >
              {state === "active" ? (
                <span className="h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
              ) : null}
              {name}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * One run the operator started, from "the ghost is reading the chat" to
 * what reached it. The stages after the ghost's part are read from the
 * queue and the fire record on every refresh, so this card says the same
 * thing on any page and after a reload.
 */
export function RunCard({ run, showChat = true }: { run: BnRunDto; showChat?: boolean }) {
  const toast = useToast();
  const dismiss = useDismissRun();
  const sendNow = useSendNow();
  const cancel = useCancelQueued();
  const now = useNow(run.stage === "thinking" || run.stage === "writing");
  const failed = (title: string) => (e: unknown) =>
    toast.push({ tone: "danger", title, description: (e as Error).message });

  const clockFrom = run.stage === "thinking" ? run.startedAtMs : (run.fire?.firedAtMs ?? null);
  const brief = run.fire?.brief ?? run.decision?.brief ?? null;
  const ghostNote = run.decision?.ghostLeftNoBrief ?? null;

  return (
    <div
      className={cn(
        "rounded-xl border bg-card p-4 space-y-3",
        run.live ? "border-accent/60" : "border-border",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2 flex-wrap text-sm min-w-0">
          <Badge tone={run.mode === "force" ? "accent" : "neutral"}>
            {run.mode === "force" ? "Forced by you" : "You asked the ghost"}
          </Badge>
          {showChat ? (
            <Link
              to={`/brownnose/${encodeURIComponent(run.sessionKey)}`}
              className="font-medium text-fg hover:underline truncate"
            >
              {run.label}
            </Link>
          ) : null}
          <span className="text-xs text-muted">started {ago(run.startedAtMs)}</span>
        </div>
        {run.stage !== "thinking" ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={dismiss.isPending}
            onClick={() => dismiss.mutate(run.id, { onError: failed("Could not dismiss") })}
          >
            Dismiss
          </Button>
        ) : null}
      </div>

      <Steps stage={run.stage} />

      <div>
        <div className="text-sm font-medium text-fg flex items-center gap-2">
          {run.headline}
          {clockFrom && run.live && run.stage !== "queued" ? (
            <span className="text-xs font-normal text-muted tabular-nums">
              {stopwatch(now - clockFrom)}
            </span>
          ) : null}
        </div>
        {run.detail ? <div className="text-sm text-muted mt-0.5">{run.detail}</div> : null}
        {run.replaced > 0 ? (
          <div className="text-xs text-muted mt-0.5">
            It took the place of the message that was already queued.
          </div>
        ) : null}
      </div>

      {run.nudge ? (
        <div className="text-sm">
          <span className="text-muted">Your nudge: </span>
          <span className="text-fg">{run.nudge}</span>
        </div>
      ) : null}

      {run.fire?.sent && run.fire.sent.length > 0 ? (
        <div className="space-y-1.5">
          <div className="text-xs text-muted">What reached the chat</div>
          <SentMessages sent={run.fire.sent} />
        </div>
      ) : null}

      {ghostNote ? (
        <div className="text-xs text-warn">
          The ghost wrote no brief of its own ({ghostNote}), so the main model is given your ask and
          the chat directly.
        </div>
      ) : null}
      {brief ? <Fold summary="the ghost's brief">{brief}</Fold> : null}

      {run.stage === "queued" && run.jobId ? (
        <div className="flex gap-2">
          {/* Already due: the daemon is picking it up, there is nothing to hurry. */}
          {run.fireAtMs !== null && run.fireAtMs <= Date.now() + 60_000 ? null : (
            <Button
              variant="secondary"
              size="sm"
              disabled={sendNow.isPending}
              onClick={() =>
                sendNow.mutate(
                  { sessionKey: run.sessionKey, jobId: run.jobId! },
                  {
                    onSuccess: () => toast.push({ tone: "ok", title: "Sending it now" }),
                    onError: failed("Could not send it now"),
                  },
                )
              }
            >
              Send now
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={cancel.isPending}
            onClick={() =>
              cancel.mutate(
                { sessionKey: run.sessionKey, jobId: run.jobId! },
                {
                  onSuccess: () =>
                    toast.push({ tone: "info", title: "Cancelled: it will not send" }),
                  onError: failed("Could not cancel"),
                },
              )
            }
          >
            Cancel it
          </Button>
        </div>
      ) : null}
    </div>
  );
}

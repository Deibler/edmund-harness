import { Badge } from "@/components/ui/Badge";
import { cn } from "@/lib/cn";
import type {
  BnDecisionDto,
  BnDecisionKind,
  BnFireDto,
  BnFireResult,
  BnHours,
  BnStatus,
} from "@api/types";
import { type ReactNode, useState } from "react";

type Tone = "neutral" | "ok" | "warn" | "danger" | "accent";

// ── time, said plainly ────────────────────────────────────────────────

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function span(ms: number): string {
  if (ms < MIN) return "under a minute";
  if (ms < HOUR) return `${Math.round(ms / MIN)} min`;
  if (ms < 2 * DAY) {
    const h = Math.round(ms / HOUR);
    return `${h} hour${h === 1 ? "" : "s"}`;
  }
  return `${Math.round(ms / DAY)} days`;
}

/** "12 min ago", "3 hours ago", "5 days ago". */
export function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "never";
  const d = now - ms;
  if (d < 0) return fromNow(ms, now);
  if (d < MIN) return "just now";
  return `${span(d)} ago`;
}

/** "in 12 min", "in 3 hours". */
export function fromNow(ms: number, now = Date.now()): string {
  const d = ms - now;
  if (d <= 0) return "now";
  return `in ${span(d)}`;
}

/** "Sat 10:00 AM" within a week, otherwise "Dec 12, 10:00 AM". */
export function clock(ms: number): string {
  const near = Math.abs(ms - Date.now()) < 6 * DAY;
  return new Date(ms).toLocaleString(
    undefined,
    near
      ? { weekday: "short", hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  );
}

/** A run's clock: "0:42", "3:07". */
export function stopwatch(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "daily 10:00 to 23:00", "weekdays 9:00 to 19:00", "4 days a week", "never". */
export function hoursSummary(hours: BnHours): string {
  if (hours.length === 0) return "never";
  const first = hours[0]!;
  const same = hours.every((w) => w.start === first.start && w.end === first.end);
  const days = new Set(hours.map((w) => w.dow));
  const range = `${first.start} to ${first.end}`;
  if (same && days.size === 7) return `daily ${range}`;
  if (same && days.size === 5 && !days.has("sat") && !days.has("sun")) return `weekdays ${range}`;
  if (same) return `${days.size} day${days.size === 1 ? "" : "s"} a week, ${range}`;
  return `${days.size} day${days.size === 1 ? "" : "s"} a week, varying hours`;
}

// ── status ────────────────────────────────────────────────────────────

const STATUS_TONE: Record<BnStatus["code"], Tone> = {
  ready: "ok",
  queued: "accent",
  waiting_reply: "warn",
  resting: "neutral",
  snoozed: "neutral",
  weekly_cap: "warn",
  outside_hours: "neutral",
  no_hours: "warn",
  off: "danger",
  not_enrolled: "neutral",
  global_off: "danger",
};

/** How "until" reads for each status. */
function untilText(status: BnStatus): string | null {
  if (!status.untilMs) return null;
  switch (status.code) {
    case "queued":
      return status.untilMs <= Date.now() ? "going out now" : `goes out ${clock(status.untilMs)}`;
    case "outside_hours":
      return `opens ${clock(status.untilMs)}`;
    case "waiting_reply":
      return `gives up ${clock(status.untilMs)}`;
    default:
      return `until ${clock(status.untilMs)}`;
  }
}

export function StatusBadge({
  status,
  stack = false,
}: {
  status: BnStatus;
  /** In a narrow column: the "until" line goes under the badge. */
  stack?: boolean;
}) {
  const until = untilText(status);
  return (
    <span
      className={cn(
        "min-w-0 max-w-full",
        stack ? "flex flex-col items-start gap-0.5" : "inline-flex items-center gap-2",
      )}
      title={status.detail}
    >
      <Badge tone={STATUS_TONE[status.code]}>{status.label}</Badge>
      {until ? <span className="text-xs text-muted truncate max-w-full">{until}</span> : null}
    </span>
  );
}

// ── fires ─────────────────────────────────────────────────────────────

/** What became of a proactive message: a few words, and fewer for a table cell. */
export function fireVerdict(f: {
  result: BnFireResult;
  outcome: BnFireDto["outcome"];
  reactionGlyph: string | null;
}): { tone: Tone; text: string; short: string } {
  if (f.result === "writing") {
    return { tone: "accent", text: "Being written now", short: "Writing now" };
  }
  if (f.result === "kept_quiet") {
    return {
      tone: "neutral",
      text: "Not sent: the main model stayed quiet",
      short: "Not sent, stayed quiet",
    };
  }
  if (f.result === "failed") {
    return { tone: "danger", text: "Not sent: the send failed", short: "Not sent, failed" };
  }
  if (f.result === "interrupted") {
    return { tone: "danger", text: "Not sent: cut off", short: "Not sent, cut off" };
  }
  switch (f.outcome) {
    case "engaged":
      return { tone: "ok", text: "Sent, they replied", short: "Sent, replied" };
    case "reacted":
      return {
        tone: "ok",
        text: f.reactionGlyph ? `Sent, they reacted ${f.reactionGlyph}` : "Sent, they reacted",
        short: "Sent, reacted",
      };
    case "ignored":
      return { tone: "warn", text: "Sent, no reply", short: "Sent, no reply" };
    case "pushed_back":
      return { tone: "danger", text: "Sent, they pushed back", short: "Sent, pushed back" };
    default:
      return { tone: "accent", text: "Sent, waiting on a reply", short: "Sent, waiting" };
  }
}

export function FireBadge({
  fire,
}: { fire: Pick<BnFireDto, "result" | "outcome" | "reactionGlyph"> }) {
  const v = fireVerdict(fire);
  return <Badge tone={v.tone}>{v.text}</Badge>;
}

/** Marks something the operator asked for. */
export function ForcedMark({ nudge }: { nudge?: string | null }) {
  return (
    <Badge tone="accent" title={nudge ? `Your nudge: ${nudge}` : "You forced this one"}>
      Forced by you
    </Badge>
  );
}

/** What the chat shows of a fire, as the messages they were. In a list
 *  (`clamp`) a long one starts at four lines and opens on request. */
export function SentMessages({
  sent,
  clamp = false,
}: { sent: BnFireDto["sent"]; clamp?: boolean }) {
  if (!sent || sent.length === 0) return null;
  return (
    <div className="space-y-1.5">
      {sent.map((m) => (
        <Bubble key={`${m.atMs}-${m.text.slice(0, 12)}`} text={m.text} clamp={clamp} />
      ))}
    </div>
  );
}

function Bubble({ text, clamp }: { text: string; clamp: boolean }) {
  const long = text.length > 260 || text.split("\n").length > 4;
  const [open, setOpen] = useState(false);
  const folded = clamp && long && !open;
  return (
    <div className="rounded-2xl rounded-bl-sm bg-accent/15 text-fg px-3 py-2 text-sm max-w-[42rem]">
      <div className={cn("whitespace-pre-wrap break-words", folded && "line-clamp-4")}>{text}</div>
      {clamp && long ? (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="mt-1 text-xs text-muted hover:text-fg"
        >
          {open ? "Show less" : "Show all of it"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The line a chat is on, where its name does not already say: a person can
 * have a chat on more than one, each with its own history here.
 */
export function lineNote(sessionKey: string): string | null {
  const line = sessionKey.split(":")[0] ?? "";
  if (line === "imessage" || line === "sms" || line === "") return null;
  return `${line} line`;
}

/** Long text that starts folded: a brief, a reason. */
export function Fold({
  summary,
  children,
  open = false,
}: { summary: string; children: ReactNode; open?: boolean }) {
  return (
    <details className="group text-xs" open={open}>
      <summary className="cursor-pointer select-none text-muted hover:text-fg list-none">
        <span className="group-open:hidden">Show {summary}</span>
        <span className="hidden group-open:inline">Hide {summary}</span>
      </summary>
      <div className="mt-1.5 text-fg/90 whitespace-pre-wrap break-words border-l-2 border-border pl-3">
        {children}
      </div>
    </details>
  );
}

// ── decisions ─────────────────────────────────────────────────────────

const KIND: Record<BnDecisionKind, { tone: Tone; text: string }> = {
  act: { tone: "ok", text: "Decided to reach out" },
  ghost_no: { tone: "neutral", text: "Ghost said no" },
  prescreen_no: { tone: "neutral", text: "Quick check said no" },
  rule: { tone: "neutral", text: "Held by a rule" },
  error: { tone: "danger", text: "Look failed" },
  note: { tone: "warn", text: "Not sent" },
};

const TRIGGER: Record<string, string> = {
  settled: "after the chat went quiet",
  sweep: "on its regular sweep",
  quiet_4h: "after 4 quiet hours",
  quiet_24h: "after a quiet day",
  window_start: "as allowed hours opened",
  operator: "asked from the dashboard",
};

export function kindLabel(kind: BnDecisionKind): { tone: Tone; text: string } {
  return KIND[kind];
}

export function triggerText(trigger: string | null): string | null {
  if (!trigger) return null;
  return TRIGGER[trigger] ?? trigger;
}

/** One line of the ghost's decision log. */
export function DecisionItem({ d }: { d: BnDecisionDto }) {
  const k =
    d.forced && d.kind === "act"
      ? { tone: "accent" as Tone, text: "Forced: reach out" }
      : KIND[d.kind];
  const woke = triggerText(d.trigger);
  const cost =
    d.elapsedMs || d.costUsd
      ? [
          d.elapsedMs ? `${Math.round(d.elapsedMs / 1000)} s` : null,
          d.costUsd ? `$${d.costUsd.toFixed(2)}` : null,
        ]
          .filter(Boolean)
          .join(", ")
      : null;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <Badge tone={k.tone}>{k.text}</Badge>
        {woke ? <span className="text-muted">{woke}</span> : null}
        {d.confidence ? <span className="text-muted">confidence {d.confidence}</span> : null}
        {d.tags.length > 0 ? <span className="text-muted">{d.tags.join(", ")}</span> : null}
        {cost ? <span className="text-muted">{cost}</span> : null}
      </div>
      {d.nudge ? (
        <div className="text-xs">
          <span className="text-muted">Your nudge: </span>
          <span className="text-fg">{d.nudge}</span>
        </div>
      ) : null}
      {d.kind === "act" ? (
        <>
          {d.fireAtMs ? (
            <div className="text-xs text-muted">Chose to send {clock(d.fireAtMs)}</div>
          ) : null}
          {d.ghostLeftNoBrief ? (
            <div className="text-xs text-warn">
              The ghost wrote no brief of its own ({d.ghostLeftNoBrief}), so the main model was
              given your ask and the chat directly.
            </div>
          ) : null}
          {d.brief ? <Fold summary="the brief">{d.brief}</Fold> : null}
        </>
      ) : d.reason ? (
        <div className={cn("text-sm", d.kind === "rule" ? "text-muted" : "text-fg/90")}>
          {d.reason}
        </div>
      ) : null}
      {d.snoozeUntilMs ? (
        <div className="text-xs text-muted">
          It chose to leave the chat alone until {clock(d.snoozeUntilMs)}.
        </div>
      ) : null}
    </div>
  );
}

// ── small layout pieces ───────────────────────────────────────────────

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-xs text-muted">{label}</div>
      <div className="text-sm text-fg">{children}</div>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="text-sm text-muted py-2">{children}</div>;
}

/** A filter chip with a count. */
export function Chip({
  active,
  onClick,
  children,
  count,
}: { active: boolean; onClick: () => void; children: ReactNode; count?: number }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-accent",
        active
          ? "border-accent bg-accent/15 text-fg"
          : "border-border text-muted hover:text-fg hover:border-muted",
      )}
    >
      {children}
      {count !== undefined ? <span className="tabular-nums opacity-70">{count}</span> : null}
    </button>
  );
}

import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/Button";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { useOverview } from "@/features/activity/useOverview";
import { useMetrics } from "@/features/metrics/useMetrics";
import { cn } from "@/lib/cn";
import { fmtTime, relativeTime } from "@/lib/time";
import type { ActivityEvent } from "@api/types";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Bot,
  ChevronRight,
  CircleAlert,
  Clock3,
  type LucideIcon,
  MessagesSquare,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const number = new Intl.NumberFormat("en-US");

export function OverviewPage() {
  const { data, error, refetch, dataUpdatedAt } = useOverview();
  const running = data?.daemon.running;
  return (
    <div>
      <PageHeader
        title="Overview"
        description={
          dataUpdatedAt
            ? `Updated ${new Date(dataUpdatedAt).toLocaleString(undefined, { month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })}`
            : undefined
        }
        actions={
          data && !error ? (
            <Link
              to="/daemon"
              title={data.daemon.pid ? `Process ${data.daemon.pid}` : undefined}
              className="inline-flex items-center gap-2 text-sm font-medium rounded-full bg-card border border-border px-3 py-2 hover:border-muted"
            >
              <span
                className={cn(
                  "size-2 rounded-full ring-4",
                  running ? "bg-ok ring-ok/10" : "bg-danger ring-danger/10",
                )}
              />
              {running
                ? "Daemon running"
                : data.daemon.loaded
                  ? "Daemon stopped"
                  : "Daemon offline"}
              <ChevronRight size={14} className="text-muted" />
            </Link>
          ) : null
        }
      />
      {error ? (
        <div className="panel p-4 mb-4 text-sm text-danger flex items-center justify-between gap-3">
          Couldn’t refresh the overview. {data ? "Showing the previous results." : ""}
          <Button onClick={() => void refetch()}>Retry</Button>
        </div>
      ) : null}
      {!data && !error ? <output className="text-muted text-sm">Checking activity…</output> : null}
      {data ? (
        <div className="space-y-5">
          <div className="grid gap-3 sm:gap-4 grid-cols-2 xl:grid-cols-4">
            <Stat
              to="/sessions"
              icon={MessagesSquare}
              label="Sessions"
              value={data.sessions.total}
              sub={`${data.sessions.dms} direct · ${data.sessions.groups} groups`}
            />
            <Stat
              to="/agents"
              icon={Bot}
              label="Background work"
              value={data.agents.active}
              tone={data.agents.stuck ? "text-warn" : ""}
              sub={
                data.agents.stuck
                  ? `${data.agents.stuck} stuck`
                  : data.agents.waiting
                    ? `${data.agents.waiting} waiting for a place`
                    : `${data.agents.last24h} agents in the last 24 hours`
              }
            />
            <Stat
              to="/cron"
              icon={Clock3}
              label="Active schedules"
              value={data.crons.active}
              sub={
                data.crons.nextDueMs
                  ? `Next ${relativeTime(data.crons.nextDueMs)}`
                  : "None upcoming"
              }
            />
            <Stat
              to="/logs"
              icon={CircleAlert}
              label="Errors"
              value={data.errorsLastHour}
              tone={data.errorsLastHour ? "text-danger" : ""}
              sub="In the last hour"
            />
          </div>
          <div className="grid gap-5 xl:grid-cols-[minmax(0,1.55fr)_minmax(21rem,1fr)] items-start">
            <Activity events={data.recent} />
            <div className="space-y-5 min-w-0">
              <SpendPanel />
              <Upcoming events={data.recent} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Stat({
  label,
  value,
  sub,
  to,
  icon: Icon,
  tone,
}: { label: string; value: number; sub: string; to: string; icon: LucideIcon; tone?: string }) {
  return (
    <Link to={to} className="panel group relative p-4 sm:p-5 transition-colors hover:border-fg/30">
      <div className="flex items-center gap-2 text-[13px] sm:text-sm text-muted font-medium">
        <Icon size={16} className="shrink-0 text-accent" />
        {label}
        <ArrowUpRight
          size={14}
          className="hidden sm:block ml-auto opacity-0 group-hover:opacity-100"
        />
      </div>
      <div className={cn("mt-3 text-3xl sm:text-4xl tracking-tight font-semibold", tone)}>
        {number.format(value)}
      </div>
      <p className="mt-1 text-xs text-muted">{sub}</p>
    </Link>
  );
}

function Activity({ events }: { events: ActivityEvent[] }) {
  const [kind, setKind] = useState("all");
  const [limit, setLimit] = useState(10);
  const filtered = events.filter(
    (e) =>
      e.kind !== "cron" &&
      (kind === "all" ||
        (kind === "messages" ? ["inbound", "outbound"].includes(e.kind) : kind === e.kind)),
  );
  return (
    <Card>
      <CardHeader
        title="Recent activity"
        right={
          <select
            className="bg-transparent rounded-lg text-sm text-muted border border-border pl-2 pr-1"
            aria-label="Activity type"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
              setLimit(10);
            }}
          >
            <option value="all">All activity</option>
            <option value="messages">Messages</option>
            <option value="agent">Agents</option>
          </select>
        }
      />
      {!filtered.length ? <p className="p-5 text-sm text-muted">No recent activity here.</p> : null}
      <ul className="divide-y divide-border">
        {filtered.slice(0, limit).map((ev) => {
          const received = ev.kind === "inbound";
          const Icon = received
            ? ArrowDownLeft
            : ev.kind === "outbound"
              ? ArrowUpRight
              : ev.kind === "agent"
                ? Bot
                : CircleAlert;
          const detail =
            ev.kind === "error"
              ? ev.text
              : ev.kind === "agent"
                ? `Agent ${ev.status} · ${ev.taskPreview}`
                : received
                  ? "Message received"
                  : "Message sent";
          const to =
            ev.kind === "error" ? "/logs" : `/sessions/${encodeURIComponent(ev.sessionKey)}`;
          return (
            <li
              key={`${ev.ts}-${ev.kind}-${ev.kind === "agent" ? ev.agentId : ev.kind === "error" ? ev.text : ev.sessionKey}`}
            >
              <Link
                to={to}
                className="group flex items-center gap-3 px-4 sm:px-5 py-3 hover:bg-bg/60"
              >
                <span
                  className={cn(
                    "grid place-items-center size-9 shrink-0 rounded-full",
                    received
                      ? "bg-ok/10 text-ok"
                      : ev.kind === "agent"
                        ? "bg-accent/10 text-accent"
                        : ev.kind === "error"
                          ? "bg-danger/10 text-danger"
                          : "bg-fg/[0.055]",
                  )}
                >
                  <Icon size={17} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold truncate group-hover:text-accent">
                    {ev.kind === "error" ? (ev.tag ?? "Error") : ev.sessionLabel}
                  </p>
                  <p className="text-xs mt-0.5 text-muted truncate" title={detail}>
                    {detail}
                  </p>
                </div>
                <time
                  className="text-xs text-muted shrink-0"
                  title={fmtTime(ev.ts)}
                  dateTime={new Date(ev.ts).toISOString()}
                >
                  {relativeTime(ev.ts)}
                </time>
                <ChevronRight size={14} className="text-muted/70" />
              </Link>
            </li>
          );
        })}
      </ul>
      {filtered.length > 10 ? (
        <button
          type="button"
          className="w-full border-t border-border text-accent py-3 text-sm font-semibold hover:bg-bg/60"
          onClick={() => setLimit(limit < filtered.length ? filtered.length : 10)}
        >
          {limit < filtered.length ? `Show ${filtered.length - limit} more` : "Show less"}
        </button>
      ) : null}
    </Card>
  );
}

function Upcoming({ events }: { events: ActivityEvent[] }) {
  const list = events.filter((e) => e.kind === "cron").sort((a, b) => a.ts - b.ts);
  if (!list.length) return null;
  return (
    <Card>
      <CardHeader
        title="Upcoming schedules"
        right={
          <Link className="text-sm text-accent font-medium" to="/cron">
            See all
          </Link>
        }
      />
      <ul className="divide-y divide-border">
        {list.slice(0, 4).map((ev) => (
          <li key={ev.jobId}>
            <Link
              to={`/sessions/${encodeURIComponent(ev.sessionKey)}`}
              className="flex items-center gap-2 py-3 px-4 sm:px-5 text-sm hover:bg-bg/60"
            >
              <div className="min-w-0 flex-1">
                <p className="font-semibold truncate">{ev.sessionLabel}</p>
                <p className="text-xs text-muted mt-0.5 truncate" title={ev.summary}>
                  {ev.summary}
                </p>
              </div>
              <span className="text-xs text-muted" title={fmtTime(ev.ts)}>
                {relativeTime(ev.ts)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const dayLabel = (day: string) =>
  new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function SpendPanel() {
  const { data, error, refetch } = useMetrics(14);
  const [day, setDay] = useState<string>();
  const [sessions, setSessions] = useState(false);
  if (!data?.byDay.length)
    return (
      <Card>
        <CardHeader title="Model spend" subtitle="Last 14 days" />
        <CardBody className="text-sm text-muted">
          {error ? (
            <button type="button" onClick={() => void refetch()}>
              Couldn’t load spending. Try again
            </button>
          ) : data ? (
            "No usage recorded yet."
          ) : (
            "Loading usage…"
          )}
        </CardBody>
      </Card>
    );
  const days = [...data.byDay].sort((a, b) => a.day.localeCompare(b.day));
  const maxCost = Math.max(...days.map((d) => d.costUsd), 0.01);
  const total = days.reduce((s, d) => s + d.costUsd, 0);
  const turns = days.reduce((s, d) => s + d.turns, 0);
  const focus = days.find((d) => d.day === day);
  return (
    <Card>
      <CardHeader
        title="Model spend"
        right={<span className="text-xs text-muted">Last 14 days</span>}
      />
      <CardBody>
        <p className="text-3xl font-semibold tracking-tight">
          {money.format(focus?.costUsd ?? total)}
        </p>
        <p className="mt-1 text-xs text-muted">
          {focus ? `${dayLabel(focus.day)} · ` : ""}
          {number.format(focus?.turns ?? turns)} model calls
        </p>
        <div
          className="h-28 mt-4 flex items-end border-b border-border gap-1"
          onMouseLeave={() => setDay(undefined)}
        >
          {days.map((d) => (
            <button
              type="button"
              key={d.day}
              className="group flex items-end h-full flex-1 min-w-0 max-w-[12%] rounded-t"
              aria-label={`${dayLabel(d.day)}, ${money.format(d.costUsd)}, ${d.turns} calls`}
              onMouseEnter={() => setDay(d.day)}
              onFocus={() => setDay(d.day)}
              onBlur={() => setDay(undefined)}
              onClick={() => setDay(d.day)}
            >
              <span
                className={cn(
                  "w-full rounded-t transition-colors",
                  day === d.day ? "bg-fg" : "bg-[rgb(var(--copper))]",
                )}
                style={{ height: `${Math.max(2, (d.costUsd / maxCost) * 100)}%` }}
              />
            </button>
          ))}
        </div>
        <div className="flex justify-between text-xs mt-1.5 text-muted">
          <span>{dayLabel(days[0].day)}</span>
          {days.length > 1 ? <span>{dayLabel(days[days.length - 1].day)}</span> : null}
        </div>
        <div className="flex items-center gap-1 mt-5 mb-3">
          <Button
            size="sm"
            variant={sessions ? "ghost" : "secondary"}
            aria-pressed={!sessions}
            onClick={() => setSessions(false)}
          >
            Subsystems
          </Button>
          <Button
            size="sm"
            variant={sessions ? "secondary" : "ghost"}
            aria-pressed={sessions}
            onClick={() => setSessions(true)}
          >
            Top sessions
          </Button>
        </div>
        <ul className="space-y-2.5 text-sm">
          {(sessions ? data.bySession : data.bySubsystem).slice(0, 6).map((s) => (
            <li
              key={"sessionKey" in s ? s.sessionKey : s.subsystem}
              className="flex justify-between gap-2"
            >
              {"sessionKey" in s ? (
                <Link
                  to={`/sessions/${encodeURIComponent(s.sessionKey)}`}
                  className="truncate hover:text-accent"
                >
                  {s.sessionKey}
                </Link>
              ) : (
                <span className="truncate">{s.subsystem}</span>
              )}
              <span className="text-xs text-muted flex items-center gap-2 whitespace-nowrap">
                {number.format(s.turns)} calls
                {"durMs" in s && s.turns > 0
                  ? ` · ${Math.round(s.durMs / s.turns / 1000)}s avg`
                  : ""}
                <strong className="text-fg text-sm font-medium min-w-14 text-right">
                  {money.format(s.costUsd)}
                </strong>
              </span>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}

import { PageHeader } from "@/components/layout/PageHeader";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Table, Td, Th, Thead, Tr } from "@/components/ui/Table";
import { useToast } from "@/components/ui/Toast";
import { ForceDialog } from "@/features/brownnose/ForceDialog";
import { RunCard } from "@/features/brownnose/RunCard";
import {
  Chip,
  Empty,
  FireBadge,
  Fold,
  ForcedMark,
  SentMessages,
  StatusBadge,
  ago,
  clock,
  fireVerdict,
  fromNow,
  kindLabel,
  lineNote,
} from "@/features/brownnose/parts";
import {
  useBrownNoseOverview,
  useCancelQueued,
  useDisable,
  useEnable,
  useSendNow,
} from "@/features/brownnose/useBrownNose";
import { cn } from "@/lib/cn";
import type { BnFireDto, BnOverview, BnQueuedDto, BnRowDto, BnWeek } from "@api/types";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

type Filter = "all" | "ready" | "queued" | "held" | "off" | "new";

const HELD = new Set([
  "waiting_reply",
  "resting",
  "snoozed",
  "weekly_cap",
  "outside_hours",
  "no_hours",
]);

function bucket(r: BnRowDto): Exclude<Filter, "all"> {
  const c = r.status.code;
  if (c === "not_enrolled") return "new";
  if (c === "off" || c === "global_off") return "off";
  if (c === "queued") return "queued";
  if (HELD.has(c)) return "held";
  return "ready";
}

const BUCKET_ORDER: Record<Exclude<Filter, "all">, number> = {
  queued: 0,
  ready: 1,
  held: 2,
  off: 3,
  new: 4,
};

/**
 * Brown nose: Edmund reaching out first. This page answers, top to bottom:
 * is anything happening right now, how has the last week gone, what is
 * about to go out, what went out and how it landed, and where every chat
 * stands. Any chat can be forced from here.
 */
export function BrownNosePage() {
  const { data, isLoading, error } = useBrownNoseOverview();
  const navigate = useNavigate();
  const [forcing, setForcing] = useState<{ sessionKey: string; label: string } | null>(null);

  return (
    <div>
      <PageHeader
        title="Brown nose"
        description="Edmund reaching out first. A ghost watches each chat, decides when something is worth saying, and hands the main model a brief to write from."
        actions={
          <Link to="/settings/brown_nose" className="text-sm text-muted hover:text-fg">
            Settings
          </Link>
        }
      />

      {error ? (
        <Card className="mb-4 border-danger/40">
          <CardBody className="text-sm text-danger">
            Could not load: {(error as Error).message}
          </CardBody>
        </Card>
      ) : null}

      {isLoading || !data ? (
        <div className="text-sm text-muted">Loading</div>
      ) : (
        <div className="space-y-4">
          <GlobalStrip data={data} />

          {data.runs.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-sm font-semibold text-fg">Started by you</h2>
              {data.runs.map((r) => (
                <RunCard key={r.id} run={r} />
              ))}
            </section>
          ) : null}

          <WeekCard week={data.week} />

          {data.queued.length > 0 ? <QueuedCard queued={data.queued} /> : null}

          <ChatsCard
            rows={data.sessions}
            onOpen={(key) => navigate(`/brownnose/${encodeURIComponent(key)}`)}
            onForce={(r) => setForcing({ sessionKey: r.sessionKey, label: r.label })}
          />

          <RecentCard fires={data.recentFires} />
        </div>
      )}

      <ForceDialog
        sessionKey={forcing?.sessionKey ?? null}
        label={forcing?.label ?? ""}
        onClose={() => setForcing(null)}
      />
    </div>
  );
}

// ── the settings in force ─────────────────────────────────────────────

function GlobalStrip({ data }: { data: BnOverview }) {
  const g = data.globals;
  if (!g.enabled) {
    return (
      <Card className="border-danger/40">
        <CardBody className="text-sm">
          <span className="font-medium text-danger">Brownnosing is switched off.</span>{" "}
          <span className="text-muted">
            The ghost looks at no chat and nothing is sent, forced or not. Turn it on in Settings.
          </span>
        </CardBody>
      </Card>
    );
  }
  return (
    <div className="flex items-center gap-x-5 gap-y-1 flex-wrap text-sm text-muted px-1">
      <span>
        <Badge tone="ok">On</Badge>
      </span>
      <span>
        Intensity <span className="text-fg font-medium">{g.intensity}</span> of 10
      </span>
      <span>
        At most <span className="text-fg font-medium">{g.weeklyCap}</span> a week per chat, about{" "}
        <span className="text-fg font-medium">{g.cooldownHours} h</span> apart
      </span>
      <span>
        On in <span className="text-fg font-medium">{data.counts.on}</span> of {data.counts.chats}{" "}
        chats
      </span>
      <span>
        Ghost: <span className="text-fg">{g.ghostModel}</span>
      </span>
    </div>
  );
}

// ── the last 7 days ───────────────────────────────────────────────────

function WeekCard({ week }: { week: BnWeek }) {
  const notSent = week.keptQuiet + week.failed;
  const settled = week.sent - week.awaiting;
  return (
    <Card>
      <CardHeader
        title="Last 7 days"
        subtitle="From a look at a chat to a message that got an answer"
      />
      <CardBody className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Stage
          n={week.looks}
          title="Looks at a chat"
          lines={[
            `${week.screenedOut} ended at the quick first check`,
            `${week.ghostNo} the ghost said no`,
            week.errors > 0 ? `${week.errors} failed` : null,
          ]}
        />
        <Stage
          n={week.decidedToAct}
          title="Decided to reach out"
          lines={[
            week.forced > 0 ? `${week.forced} forced by you` : "none forced by you",
            week.notSent > 0 ? `${week.notSent} never left the queue` : null,
          ]}
        />
        <Stage
          n={week.sent}
          title="Messages sent"
          tone={week.sent > 0 ? "ok" : undefined}
          lines={[
            notSent > 0
              ? `the main model was handed ${week.keptQuiet} more and stayed quiet`
              : "the main model held none back",
            week.failed > 0 ? `${week.failed} failed to send` : null,
          ]}
        />
        <Stage
          n={week.replied + week.reacted}
          title="Got an answer"
          tone={week.replied + week.reacted > 0 ? "ok" : undefined}
          lines={[
            settled > 0 ? `${week.ignored} got no reply` : null,
            week.pushedBack > 0 ? `${week.pushedBack} pushed back` : null,
            week.awaiting > 0 ? `${week.awaiting} still waiting` : null,
          ]}
        />
      </CardBody>
      {week.ruleHeld > 0 ? (
        <div className="px-4 pb-3 text-xs text-muted">
          Pacing rules (rest between messages, weekly limit, allowed hours) held a chat back{" "}
          {week.ruleHeld} more times before any model ran. Those cost nothing and are not counted as
          looks.
        </div>
      ) : null}
    </Card>
  );
}

function Stage({
  n,
  title,
  lines,
  tone,
}: { n: number; title: string; lines: Array<string | null>; tone?: "ok" }) {
  return (
    <div>
      <div
        className={cn("text-3xl font-semibold tabular-nums", tone === "ok" ? "text-ok" : "text-fg")}
      >
        {n}
      </div>
      <div className="text-sm font-medium text-fg">{title}</div>
      <ul className="mt-1 space-y-0.5 text-xs text-muted">
        {lines.filter(Boolean).map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </div>
  );
}

// ── about to go out ───────────────────────────────────────────────────

function QueuedCard({ queued }: { queued: BnQueuedDto[] }) {
  const toast = useToast();
  const sendNow = useSendNow();
  const cancel = useCancelQueued();
  const failed = (title: string) => (e: unknown) =>
    toast.push({ tone: "danger", title, description: (e as Error).message });
  return (
    <Card>
      <CardHeader
        title={`Up next (${queued.length})`}
        subtitle="Written up by the ghost, waiting for their moment"
      />
      <CardBody className="space-y-4">
        {queued.length === 0 ? <Empty>Nothing is queued for any chat.</Empty> : null}
        {queued.map((q) => {
          const ref = { sessionKey: q.sessionKey, jobId: q.jobId };
          return (
            <div key={q.jobId} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                  <Link
                    to={`/brownnose/${encodeURIComponent(q.sessionKey)}`}
                    className="text-sm font-medium text-fg hover:underline truncate"
                  >
                    {q.label}
                  </Link>
                  <span className="text-xs text-muted">
                    {q.nextFireMs <= Date.now()
                      ? "going out now"
                      : `${clock(q.nextFireMs)} (${fromNow(q.nextFireMs)})`}
                  </span>
                  {q.forced ? <ForcedMark nudge={q.nudge} /> : null}
                </div>
                <div className="flex gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={sendNow.isPending}
                    title="Send it now, whatever pacing would have said"
                    onClick={() =>
                      sendNow.mutate(ref, {
                        onSuccess: () =>
                          toast.push({ tone: "ok", title: `Sending to ${q.label} now` }),
                        onError: failed("Could not send it now"),
                      })
                    }
                  >
                    Send now
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={cancel.isPending}
                    onClick={() =>
                      cancel.mutate(ref, {
                        onSuccess: () =>
                          toast.push({ tone: "info", title: "Cancelled: it will not send" }),
                        onError: failed("Could not cancel"),
                      })
                    }
                  >
                    Cancel
                  </Button>
                </div>
              </div>
              <Fold summary="the brief">{q.brief}</Fold>
            </div>
          );
        })}
      </CardBody>
    </Card>
  );
}

// ── what went out ─────────────────────────────────────────────────────

function RecentCard({ fires }: { fires: BnFireDto[] }) {
  return (
    <Card>
      <CardHeader
        title="Latest attempts"
        subtitle="The last ten times a brief reached the main model, and what the chat shows"
      />
      <CardBody className="lg:columns-2 gap-x-8">
        {fires.length === 0 ? <Empty>Nothing yet.</Empty> : null}
        {fires.map((f) => (
          <div key={f.id} className="space-y-1.5 min-w-0 break-inside-avoid pb-5">
            <div className="flex items-center gap-2 flex-wrap">
              <Link
                to={`/brownnose/${encodeURIComponent(f.sessionKey)}`}
                className="text-sm font-medium text-fg hover:underline truncate"
              >
                {f.label}
              </Link>
              {lineNote(f.sessionKey) ? (
                <span className="text-xs text-muted">{lineNote(f.sessionKey)}</span>
              ) : null}
              <span className="text-xs text-muted">{ago(f.firedAtMs)}</span>
              <FireBadge fire={f} />
              {f.forced ? <ForcedMark nudge={f.nudge} /> : null}
            </div>
            <SentMessages sent={f.sent} clamp />
            <Fold summary="the brief">{f.brief}</Fold>
          </div>
        ))}
      </CardBody>
    </Card>
  );
}

// ── every chat ────────────────────────────────────────────────────────

/** Rows shown before the "show all" button: about a screen. */
const FIRST_ROWS = 12;

function ChatsCard({
  rows,
  onOpen,
  onForce,
}: { rows: BnRowDto[]; onOpen: (key: string) => void; onForce: (r: BnRowDto) => void }) {
  const toast = useToast();
  const enable = useEnable();
  const disable = useDisable();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const counts = useMemo(() => {
    const c: Record<Filter, number> = {
      all: rows.length,
      ready: 0,
      queued: 0,
      held: 0,
      off: 0,
      new: 0,
    };
    for (const r of rows) c[bucket(r)]++;
    return c;
  }, [rows]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows
      .filter((r) => filter === "all" || bucket(r) === filter)
      .filter(
        (r) =>
          !q ||
          r.label.toLowerCase().includes(q) ||
          r.members.some((m) => m.toLowerCase().includes(q)) ||
          r.sessionKey.toLowerCase().includes(q),
      )
      .sort((a, b) => {
        if (a.running !== b.running) return a.running ? -1 : 1;
        const o = BUCKET_ORDER[bucket(a)] - BUCKET_ORDER[bucket(b)];
        if (o !== 0) return o;
        return (b.lastInboundMs ?? 0) - (a.lastInboundMs ?? 0);
      });
  }, [rows, query, filter]);

  // The whole list is a long scroll. Unfiltered it starts with the chats
  // most likely wanted (working, queued, ready, most recently heard from);
  // a search or a filter always shows every match.
  const [showAll, setShowAll] = useState(false);
  const narrowed = query.trim() !== "" || filter !== "all";
  const visible = narrowed || showAll ? shown : shown.slice(0, FIRST_ROWS);
  const hidden = shown.length - visible.length;

  const toggle = (r: BnRowDto) => {
    const done = (title: string) => () => toast.push({ tone: "ok", title });
    const failed = (e: unknown) =>
      toast.push({
        tone: "danger",
        title: "Could not change it",
        description: (e as Error).message,
      });
    if (r.enabled) {
      disable.mutate(
        { sessionKey: r.sessionKey },
        { onSuccess: done(`Off for ${r.label}`), onError: failed },
      );
    } else {
      enable.mutate(r.sessionKey, { onSuccess: done(`On for ${r.label}`), onError: failed });
    }
  };

  return (
    <Card>
      <CardHeader title="Chats" subtitle="Click a chat for its queue, history and allowed hours" />
      <div className="px-4 py-3 border-b border-border flex items-center gap-3 flex-wrap">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find a chat or a person"
          aria-label="Find a chat"
          className="max-w-xs bg-bg"
        />
        <div className="flex gap-1.5 flex-wrap">
          <Chip active={filter === "all"} onClick={() => setFilter("all")} count={counts.all}>
            All
          </Chip>
          <Chip active={filter === "ready"} onClick={() => setFilter("ready")} count={counts.ready}>
            Ready
          </Chip>
          <Chip
            active={filter === "queued"}
            onClick={() => setFilter("queued")}
            count={counts.queued}
          >
            Queued
          </Chip>
          <Chip active={filter === "held"} onClick={() => setFilter("held")} count={counts.held}>
            Held back
          </Chip>
          <Chip active={filter === "off"} onClick={() => setFilter("off")} count={counts.off}>
            Off
          </Chip>
          <Chip active={filter === "new"} onClick={() => setFilter("new")} count={counts.new}>
            Not set up
          </Chip>
        </div>
      </div>
      <CardBody className="p-0">
        {shown.length === 0 ? (
          <div className="p-4">
            <Empty>No chat matches.</Empty>
          </div>
        ) : (
          <Table className="table-fixed min-w-[60rem]">
            <Thead>
              <Tr>
                <Th className="w-[19%]">Chat</Th>
                <Th className="w-[13%]">Right now</Th>
                <Th className="w-[7%]">This week</Th>
                <Th className="w-[12%]">They last wrote</Th>
                <Th className="w-[13%]">Last attempt</Th>
                <Th>Ghost's last look</Th>
                <Th className="w-40 text-right">Actions</Th>
              </Tr>
            </Thead>
            <tbody>
              {visible.map((r) => (
                <Tr
                  key={r.sessionKey}
                  className="cursor-pointer"
                  onClick={() => onOpen(r.sessionKey)}
                >
                  <Td>
                    <div className="font-medium text-fg truncate" title={r.label}>
                      {r.label}
                    </div>
                    <div className="text-xs text-muted truncate">
                      {r.isGroup
                        ? r.members.length > 0
                          ? `Group: ${r.members.join(", ")}`
                          : "Group"
                        : r.channel === "sms"
                          ? "Direct, text-message line"
                          : lineNote(r.sessionKey)
                            ? `Direct, ${lineNote(r.sessionKey)}`
                            : "Direct"}
                    </div>
                  </Td>
                  <Td>
                    {r.running ? (
                      <Badge tone="accent">Ghost is working</Badge>
                    ) : (
                      <StatusBadge status={r.status} stack />
                    )}
                  </Td>
                  <Td className="text-xs text-muted tabular-nums whitespace-nowrap">
                    {r.weeklyCap === null ? "" : `${r.weeklyUsed} of ${r.weeklyCap}`}
                  </Td>
                  <Td className="text-xs text-muted whitespace-nowrap">
                    {r.lastInboundMs ? ago(r.lastInboundMs) : "never"}
                  </Td>
                  <Td className="text-xs">
                    {r.lastFire ? (
                      <span title={fireVerdict(r.lastFire).text}>
                        <span className="block text-fg/80 truncate">
                          {fireVerdict(r.lastFire).short}
                        </span>
                        <span className="block text-muted truncate">
                          {ago(r.lastFire.firedAtMs)}
                        </span>
                      </span>
                    ) : (
                      <span className="text-muted">none yet</span>
                    )}
                  </Td>
                  <Td className="text-xs">
                    {r.lastLook ? (
                      <span title={r.lastLook.reason ?? undefined}>
                        <span className="block text-muted truncate">
                          {ago(r.lastLook.tickAtMs)}:{" "}
                          {kindLabel(r.lastLook.kind).text.toLowerCase()}
                        </span>
                        {r.lastLook.reason && r.lastLook.kind !== "act" ? (
                          <span className="block text-fg/70 truncate">{r.lastLook.reason}</span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="text-muted">never</span>
                    )}
                  </Td>
                  <Td onClick={(e) => e.stopPropagation()}>
                    <div className="flex gap-1.5 justify-end">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={r.running}
                        onClick={() => onForce(r)}
                        title="Have Edmund reach out to this chat, with an optional nudge"
                      >
                        Force
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={enable.isPending || disable.isPending}
                        onClick={() => toggle(r)}
                      >
                        {r.enabled ? "Turn off" : "Turn on"}
                      </Button>
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
        {hidden > 0 || (showAll && !narrowed && shown.length > FIRST_ROWS) ? (
          <div className="pt-3">
            <Button variant="ghost" size="sm" onClick={() => setShowAll((v) => !v)}>
              {hidden > 0 ? `Show all ${shown.length} chats` : `Show the first ${FIRST_ROWS}`}
            </Button>
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}

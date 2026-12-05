import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/Button";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { useToast } from "@/components/ui/Toast";
import { ForceDialog } from "@/features/brownnose/ForceDialog";
import { RunCard } from "@/features/brownnose/RunCard";
import {
  Chip,
  DecisionItem,
  Empty,
  Fact,
  FireBadge,
  Fold,
  ForcedMark,
  SentMessages,
  StatusBadge,
  ago,
  clock,
  fromNow,
  hoursSummary,
  lineNote,
} from "@/features/brownnose/parts";
import {
  useAsk,
  useBrownNoseDetail,
  useCancelQueued,
  useClearSnooze,
  useDisable,
  useEnable,
  useRescheduleQueued,
  useReset,
  useSendNow,
  useSetHours,
} from "@/features/brownnose/useBrownNose";
import type { BnDecisionDto, BnDetail, BnFireDto, BnHours, BnQueuedDto } from "@api/types";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

const DOWS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
type Dow = (typeof DOWS)[number];
type DayRow = { on: boolean; start: string; end: string };
type HoursState = Record<Dow, DayRow>;

/**
 * One chat's proactive side: where it stands and why, the button that
 * forces a brownnose, what is queued, everything that has happened in
 * order, and the hours messages may go out.
 */
export function BrownNoseDetailPage() {
  const { key: encodedKey } = useParams<{ key: string }>();
  const sessionKey = encodedKey ? decodeURIComponent(encodedKey) : null;
  const navigate = useNavigate();
  const toast = useToast();
  const detail = useBrownNoseDetail(sessionKey);
  const enable = useEnable();
  const disable = useDisable();
  const reset = useReset();
  const clearSnooze = useClearSnooze();
  const ask = useAsk();
  const [forcing, setForcing] = useState(false);

  if (!sessionKey) return <div className="text-sm text-muted">No chat given.</div>;
  const d = detail.data?.sessionKey === sessionKey ? detail.data : undefined;

  const ok = (title: string, description?: string) => () =>
    toast.push({ tone: "ok", title, description });
  const failed = (title: string) => (e: unknown) =>
    toast.push({ tone: "danger", title, description: (e as Error).message });
  const working = d?.runs.some((r) => r.stage === "thinking") ?? false;

  return (
    <div>
      <Link to="/brownnose" className="text-sm text-muted hover:text-fg">
        All chats
      </Link>
      <div className="mt-2">
        <PageHeader
          title={d?.label ?? sessionKey}
          description={d ? whoLine(d) : ""}
          actions={
            d ? (
              <>
                <Button
                  variant="secondary"
                  disabled={working || ask.isPending}
                  title="The ghost looks now and decides for itself. It may say no."
                  onClick={() =>
                    ask.mutate(sessionKey, {
                      onSuccess: ok(
                        "The ghost is looking",
                        "It decides for itself whether to reach out.",
                      ),
                      onError: failed("Could not start"),
                    })
                  }
                >
                  Ask the ghost
                </Button>
                <Button variant="primary" disabled={working} onClick={() => setForcing(true)}>
                  Force a brownnose
                </Button>
              </>
            ) : null
          }
        />
      </div>

      {detail.error ? (
        <Card className="mb-4 border-danger/40">
          <CardBody className="text-sm text-danger">
            Could not load: {(detail.error as Error).message}
          </CardBody>
        </Card>
      ) : null}

      {!d ? (
        <div className="text-sm text-muted">Loading</div>
      ) : (
        <div className="space-y-4">
          {/* ── where it stands ── */}
          <Card>
            <CardBody className="space-y-4">
              <div className="flex items-start justify-between gap-4 flex-wrap">
                <div className="space-y-1.5 max-w-2xl">
                  <StatusBadge status={d.status} />
                  <p className="text-sm text-fg/90">{d.status.detail}</p>
                </div>
                <div className="flex gap-2 flex-wrap">
                  {d.prefs?.snoozeActive ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        clearSnooze.mutate(sessionKey, {
                          onSuccess: ok("The ghost will look at this chat again"),
                          onError: failed("Could not change it"),
                        })
                      }
                    >
                      Let the ghost look again
                    </Button>
                  ) : null}
                  {d.prefs?.enabled ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        disable.mutate(
                          { sessionKey },
                          {
                            onSuccess: ok("Off for this chat"),
                            onError: failed("Could not change it"),
                          },
                        )
                      }
                    >
                      Turn off
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        enable.mutate(sessionKey, {
                          onSuccess: ok("On for this chat"),
                          onError: failed("Could not change it"),
                        })
                      }
                    >
                      Turn on
                    </Button>
                  )}
                  {d.prefs ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      title="Forget this chat's settings. It is set up again with the defaults the next time the ghost looks."
                      onClick={() => {
                        if (
                          confirm(
                            "Forget this chat's brownnose settings (hours, pacing, what they asked for)? Its history stays.",
                          )
                        ) {
                          reset.mutate(sessionKey, {
                            onSuccess: () => {
                              toast.push({ tone: "ok", title: "Settings forgotten" });
                              navigate("/brownnose");
                            },
                            onError: failed("Could not reset"),
                          });
                        }
                      }}
                    >
                      Reset
                    </Button>
                  ) : null}
                </div>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <Fact label="Reached them this week">
                  {d.weeklyCap === null ? "not set up" : `${d.weeklyUsed} of ${d.weeklyCap}`}
                </Fact>
                <Fact label="They last wrote">{ago(d.lastInboundMs)}</Fact>
                <Fact label="Allowed hours">
                  {d.prefs ? hoursSummary(d.prefs.activeHours) : "not set up"}
                </Fact>
                <Fact label="Rest between messages">{paceText(d)}</Fact>
              </div>
            </CardBody>
          </Card>

          {/* ── started by the operator ── */}
          {d.runs.map((r) => (
            <RunCard key={r.id} run={r} showChat={false} />
          ))}

          {/* ── about to go out ── */}
          <QueuedCard sessionKey={sessionKey} queued={d.queued} />

          {/* ── everything, in order ── */}
          <ActivityCard d={d} />

          {/* ── what they asked for ── */}
          {d.prefs && (d.prefs.userNote || d.prefs.focusSuggestions.length > 0) ? (
            <Card>
              <CardHeader
                title="What they asked for"
                subtitle="Set by the person, in the chat or on their own settings page. The ghost reads these on every look."
              />
              <CardBody className="space-y-2 text-sm">
                {d.prefs.userNote ? (
                  <p className="text-fg whitespace-pre-wrap">{d.prefs.userNote}</p>
                ) : null}
                {d.prefs.focusSuggestions.length > 0 ? (
                  <ul className="space-y-1">
                    {d.prefs.focusSuggestions.map((f) => (
                      <li key={f.topic} className="text-fg/90">
                        {f.topic}
                        <span className="text-xs text-muted">
                          {" "}
                          used {f.usageCount} time{f.usageCount === 1 ? "" : "s"}
                          {f.expiresAtMs ? `, until ${clock(f.expiresAtMs)}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </CardBody>
            </Card>
          ) : null}

          {/* ── allowed hours ── */}
          <HoursCard
            sessionKey={sessionKey}
            timezone={d.prefs?.timezone ?? "America/New_York"}
            activeHours={d.prefs?.activeHours ?? []}
          />

          {/* ── the ghost's own notes ── */}
          {d.workspace.currentNotes || d.workspace.files.length > 0 ? (
            <Card>
              <CardHeader
                title="The ghost's notes"
                subtitle="What it keeps between looks at this chat: running notes, drafts, research"
              />
              <CardBody className="text-sm space-y-2">
                {d.workspace.currentNotes ? (
                  <pre className="text-xs bg-bg rounded-md p-3 whitespace-pre-wrap max-h-64 overflow-auto">
                    {d.workspace.currentNotes}
                  </pre>
                ) : null}
                {d.workspace.files.map((f) => (
                  <div key={f.path} className="text-xs text-muted">
                    {f.rel}, {(f.sizeBytes / 1024).toFixed(1)} KB, changed {ago(f.modifiedAtMs)}
                  </div>
                ))}
              </CardBody>
            </Card>
          ) : null}
        </div>
      )}

      <ForceDialog
        sessionKey={forcing ? sessionKey : null}
        label={d?.label ?? sessionKey}
        onClose={() => setForcing(false)}
      />
    </div>
  );
}

function whoLine(d: BnDetail): string {
  const line = d.channel === "sms" ? "text-message line" : (lineNote(d.sessionKey) ?? "iMessage");
  if (d.isGroup) {
    return d.members.length > 0 ? `Group on ${line}: ${d.members.join(", ")}` : `Group on ${line}`;
  }
  return `Direct on ${line}: ${d.handle}`;
}

function paceText(d: BnDetail): string {
  if (!d.prefs) return "not set up";
  const m = d.prefs.cooldownMultiplier;
  if (m > 1.05) return `${m.toFixed(1)} times longer: messages went unanswered`;
  if (m < 0.95) return `${m.toFixed(2)} of normal: they answer`;
  return "normal";
}

// ── queued ────────────────────────────────────────────────────────────

function QueuedCard({ sessionKey, queued }: { sessionKey: string; queued: BnQueuedDto[] }) {
  const toast = useToast();
  const cancel = useCancelQueued();
  const sendNow = useSendNow();
  const reschedule = useRescheduleQueued();
  const [editing, setEditing] = useState<string | null>(null);
  const [newTime, setNewTime] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const failed = (title: string) => (e: unknown) =>
    toast.push({ tone: "danger", title, description: (e as Error).message });

  const saveEdit = (jobId: string) => {
    const atMs = new Date(newTime).getTime();
    if (!Number.isFinite(atMs) || atMs <= Date.now()) {
      setErr("Pick a time in the future.");
      return;
    }
    reschedule.mutate(
      { sessionKey, jobId, atMs },
      {
        onSuccess: (res) => {
          setEditing(null);
          setErr(null);
          toast.push({
            tone: "ok",
            title: `Moved to ${clock(res.nextFireMs)}`,
            description: res.expiryExtended
              ? "Its expiry was pushed back so it still sends."
              : undefined,
          });
        },
        onError: (e) => setErr((e as Error).message),
      },
    );
  };

  return (
    <Card>
      <CardHeader
        title={queued.length === 0 ? "Nothing queued" : "Queued to go out"}
        subtitle={
          queued.length === 0
            ? "When the ghost decides to reach out, or you force it, the message waits here until its moment."
            : "The main model writes the message from this brief when the time comes"
        }
      />
      {queued.length > 0 ? (
        <CardBody className="space-y-4">
          {queued.map((q) => {
            const ref = { sessionKey, jobId: q.jobId };
            return (
              <div key={q.jobId} className="space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap text-sm">
                    <span className="font-medium text-fg">
                      {q.nextFireMs <= Date.now()
                        ? "Going out now"
                        : `Goes out ${clock(q.nextFireMs)}`}
                    </span>
                    {q.nextFireMs > Date.now() ? (
                      <span className="text-xs text-muted">{fromNow(q.nextFireMs)}</span>
                    ) : null}
                    {q.forced ? <ForcedMark nudge={q.nudge} /> : null}
                    {q.expiresAtMs ? (
                      <span className="text-xs text-muted">
                        dropped if not sent by {clock(q.expiresAtMs)}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex gap-1.5">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={sendNow.isPending}
                      title="Send it now, whatever pacing would have said"
                      onClick={() =>
                        sendNow.mutate(ref, {
                          onSuccess: () => toast.push({ tone: "ok", title: "Sending it now" }),
                          onError: failed("Could not send it now"),
                        })
                      }
                    >
                      Send now
                    </Button>
                    {editing === q.jobId ? null : (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setEditing(q.jobId);
                          setErr(null);
                          setNewTime(toLocalInput(q.nextFireMs));
                        }}
                      >
                        Change time
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={cancel.isPending}
                      onClick={() => {
                        if (confirm("Cancel this queued message? It will never send.")) {
                          cancel.mutate(ref, {
                            onSuccess: () =>
                              toast.push({ tone: "info", title: "Cancelled: it will not send" }),
                            onError: failed("Could not cancel"),
                          });
                        }
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
                {editing === q.jobId ? (
                  <div className="flex items-center gap-2 flex-wrap">
                    <input
                      type="datetime-local"
                      aria-label="New time"
                      className="bg-bg border border-border rounded-md px-2 py-1 text-sm text-fg"
                      value={newTime}
                      onChange={(e) => setNewTime(e.target.value)}
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={reschedule.isPending}
                      onClick={() => saveEdit(q.jobId)}
                    >
                      Save time
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setEditing(null)}>
                      Keep as is
                    </Button>
                    {err ? <span className="text-xs text-danger">{err}</span> : null}
                  </div>
                ) : null}
                {q.nudge ? (
                  <div className="text-sm">
                    <span className="text-muted">Your nudge: </span>
                    <span className="text-fg">{q.nudge}</span>
                  </div>
                ) : null}
                <Fold summary="the brief" open>
                  {q.brief}
                </Fold>
              </div>
            );
          })}
        </CardBody>
      ) : null}
    </Card>
  );
}

// ── activity ──────────────────────────────────────────────────────────

type Entry =
  | { at: number; id: string; type: "fire"; fire: BnFireDto }
  | { at: number; id: string; type: "decision"; decision: BnDecisionDto };

type View = "key" | "messages" | "all";

/** Rule holds and first-check noes are most of the log and say little. */
const isKey = (e: Entry) =>
  e.type === "fire" || (e.decision.kind !== "rule" && e.decision.kind !== "prescreen_no");

function ActivityCard({ d }: { d: BnDetail }) {
  const [view, setView] = useState<View>("key");
  const entries = useMemo<Entry[]>(() => {
    const out: Entry[] = [
      ...d.fires.map((f) => ({ at: f.firedAtMs, id: `f${f.id}`, type: "fire" as const, fire: f })),
      ...d.decisions.map((x, i) => ({
        at: x.tickAtMs,
        id: `d${x.tickAtMs}-${i}`,
        type: "decision" as const,
        decision: x,
      })),
    ];
    return out.sort((a, b) => b.at - a.at);
  }, [d.fires, d.decisions]);

  const shown = entries.filter((e) =>
    view === "all" ? true : view === "messages" ? e.type === "fire" : isKey(e),
  );
  const s = d.stats;

  return (
    <Card>
      <CardHeader
        title="What has happened"
        subtitle={
          s.looks === 0
            ? "The ghost has not looked at this chat yet"
            : `Of the last ${s.looks} looks: ${s.acts} decided to reach out, ${s.ghostNos} the ghost said no, ${s.screenedOut} ended at the quick first check${s.errors > 0 ? `, ${s.errors} failed` : ""}`
        }
      />
      <div className="px-4 py-3 border-b border-border flex gap-1.5 flex-wrap">
        <Chip
          active={view === "key"}
          onClick={() => setView("key")}
          count={entries.filter(isKey).length}
        >
          Key moments
        </Chip>
        <Chip
          active={view === "messages"}
          onClick={() => setView("messages")}
          count={d.fires.length}
        >
          Messages only
        </Chip>
        <Chip active={view === "all"} onClick={() => setView("all")} count={entries.length}>
          Everything
        </Chip>
      </div>
      <CardBody>
        {shown.length === 0 ? (
          <Empty>Nothing here yet.</Empty>
        ) : (
          <ol className="space-y-5 max-h-[44rem] overflow-auto pr-2">
            {shown.map((e) => (
              <li key={e.id} className="grid grid-cols-[7.5rem_1fr] gap-3">
                <div className="text-xs text-muted pt-0.5">
                  <div className="text-fg/80">{ago(e.at)}</div>
                  <div>{clock(e.at)}</div>
                </div>
                {e.type === "fire" ? <FireEntry fire={e.fire} /> : <DecisionItem d={e.decision} />}
              </li>
            ))}
          </ol>
        )}
      </CardBody>
    </Card>
  );
}

function FireEntry({ fire }: { fire: BnFireDto }) {
  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex items-center gap-2 flex-wrap">
        <FireBadge fire={fire} />
        {fire.forced ? <ForcedMark nudge={fire.nudge} /> : null}
        {fire.tags.length > 0 ? (
          <span className="text-xs text-muted">{fire.tags.join(", ")}</span>
        ) : null}
      </div>
      {fire.nudge ? (
        <div className="text-xs">
          <span className="text-muted">Your nudge: </span>
          <span className="text-fg">{fire.nudge}</span>
        </div>
      ) : null}
      <SentMessages sent={fire.sent} />
      <Fold summary="the brief the main model was given">{fire.brief}</Fold>
    </div>
  );
}

// ── allowed hours ─────────────────────────────────────────────────────

function HoursCard({
  sessionKey,
  timezone,
  activeHours,
}: { sessionKey: string; timezone: string; activeHours: BnHours }) {
  const toast = useToast();
  const setHours = useSetHours();
  const [rows, setRows] = useState<HoursState>(() => hoursToState(activeHours));
  const [dirty, setDirty] = useState(false);

  // Follow the server while the operator has no unsaved edits.
  // biome-ignore lint/correctness/useExhaustiveDependencies: serialize for cheap deep-compare
  useEffect(() => {
    if (!dirty) setRows(hoursToState(activeHours));
  }, [JSON.stringify(activeHours)]);

  const update = (dow: Dow, patch: Partial<DayRow>) => {
    setRows((r) => ({ ...r, [dow]: { ...r[dow], ...patch } }));
    setDirty(true);
  };

  const save = () => {
    const out = DOWS.filter((d) => rows[d].on).map((d) => ({
      dow: d,
      start: rows[d].start || "09:00",
      end: rows[d].end || "21:00",
    }));
    setHours.mutate(
      { sessionKey, activeHours: out },
      {
        onSuccess: () => {
          setDirty(false);
          toast.push({
            tone: "ok",
            title: "Hours saved",
            description: out.length === 0 ? "No day is on: nothing will be sent." : undefined,
          });
        },
        onError: (e) =>
          toast.push({
            tone: "danger",
            title: "Could not save hours",
            description: (e as Error).message,
          }),
      },
    );
  };

  return (
    <Card>
      <CardHeader
        title="Allowed hours"
        subtitle={`When a message may go out to this chat, in ${timezone}. A forced one waits for these too. No day on means never.`}
        right={
          dirty ? (
            <div className="flex gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setRows(hoursToState(activeHours));
                  setDirty(false);
                }}
              >
                Undo
              </Button>
              <Button variant="primary" size="sm" disabled={setHours.isPending} onClick={save}>
                Save hours
              </Button>
            </div>
          ) : null
        }
      />
      <CardBody>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
          {DOWS.map((dow) => (
            <div
              key={dow}
              className={`flex items-center gap-2 border border-border rounded-md px-2 py-1.5 ${rows[dow].on ? "" : "opacity-50"}`}
            >
              <label className="flex items-center gap-1.5 w-14 cursor-pointer">
                <input
                  type="checkbox"
                  checked={rows[dow].on}
                  onChange={(e) => update(dow, { on: e.target.checked })}
                />
                <span className="text-xs uppercase font-medium">{dow}</span>
              </label>
              <input
                type="time"
                aria-label={`${dow} from`}
                className="bg-bg border border-border rounded px-1.5 py-0.5 text-xs flex-1 min-w-0 text-fg"
                value={rows[dow].start}
                disabled={!rows[dow].on}
                onChange={(e) => update(dow, { start: e.target.value })}
              />
              <span className="text-xs text-muted">to</span>
              <input
                type="time"
                aria-label={`${dow} until`}
                className="bg-bg border border-border rounded px-1.5 py-0.5 text-xs flex-1 min-w-0 text-fg"
                value={rows[dow].end}
                disabled={!rows[dow].on}
                onChange={(e) => update(dow, { end: e.target.value })}
              />
            </div>
          ))}
        </div>
      </CardBody>
    </Card>
  );
}

function hoursToState(activeHours: BnHours): HoursState {
  const out = {} as HoursState;
  for (const dow of DOWS) {
    const w = activeHours.find((h) => h.dow === dow);
    out[dow] = { on: !!w, start: w?.start ?? "09:00", end: w?.end ?? "21:00" };
  }
  return out;
}

/** unix-ms → value for <input type="datetime-local"> in the browser's zone. */
function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

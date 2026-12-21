import { PageHeader } from "@/components/layout/PageHeader";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardBody } from "@/components/ui/Card";
import { Dialog } from "@/components/ui/Dialog";
import { Input } from "@/components/ui/Input";
import { api } from "@/lib/api";
import type { WrappedOverview, WrappedRow } from "@api/types";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Gift, Search, UserRound, UsersRound } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";

type WrappedTheme = keyof NonNullable<WrappedRow["review"]>["versions"];
const themes: Record<WrappedTheme, string> = {
  sky: "Night sky",
  grooves: "On repeat",
  paper: "Field notes",
};
const activityChoice = (row: WrappedRow) => ({
  ...(row.otherReason && { includeOther: true }),
  ...(row.resumable && { resume: true }),
});
const draftAction = (row: WrappedRow, automatic: boolean) => {
  if (row.resumable) return automatic ? "Resume automatically" : "Resume";
  if (automatic) return "Run automatically";
  return row.state === "failed" ? "Try again" : "Create draft";
};
const pauseTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const paused = (row: WrappedRow) => !row.deliveredMs && (row.snoozeUntilMs ?? 0) > Date.now();
const pauseMessage = (row: WrappedRow) =>
  `Delivery paused until ${pauseTime.format(row.snoozeUntilMs!)} or their next message.`;
const busy = (r: WrappedRow) => r.state === "building" || r.state === "publishing";
type Action = "draft" | "approve" | "withdraw" | "discard";
const currentYear = Number(
  new Date().toLocaleString("en-US", { timeZone: "America/New_York", year: "numeric" }),
);

export function WrappedPage() {
  const [year, setYear] = useState(currentYear);
  const [filter, setFilter] = useState("");
  const [view, setView] = useState("all");
  const [automatic, setAutomatic] = useState(false);
  const [autoTheme, setAutoTheme] = useState<WrappedTheme>("sky");
  const [autoSchedule, setAutoSchedule] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [selection, setSelection] = useState<{ row: WrappedRow; action: Action } | null>(null);
  const [theme, setTheme] = useState<WrappedTheme>("sky");
  const [when, setWhen] = useState<"reply" | "direct" | "now">("reply");
  const [checked, setChecked] = useState(false);
  const [direction, setDirection] = useState("");
  const { data, error, refetch } = useQuery({
    queryKey: ["wrapped", year],
    queryFn: () => api<WrappedOverview>(`/api/wrapped?year=${year}`),
    refetchInterval: (q) => (q.state.data?.rows.some(busy) ? 2500 : 30000),
  });
  const submit = useMutation({
    mutationFn: async () => {
      if (!selection) return;
      const { row, action } = selection;
      const body =
        action === "approve"
          ? {
              action,
              theme,
              version: row.review?.versions[theme],
              when,
            }
          : action === "draft" && automatic
            ? {
                action: "auto",
                ...activityChoice(row),
                direction,
                theme: autoTheme,
                when: row.proactive && autoSchedule ? "direct" : "reply",
              }
            : { action, direction, ...(action === "draft" && activityChoice(row)) };
      await api(`/api/wrapped/${year}/${row.id}`, { method: "POST", body });
    },
    onSuccess: () => setSelection(null),
    onSettled: () => void refetch(),
  });
  function open(row: WrappedRow, action: Action) {
    submit.reset();
    setSelection({ row, action });
    setTheme("sky");
    setWhen("reply");
    setChecked(false);
    setDirection("");
  }
  const row = selection?.row;
  const action = selection?.action;
  // Keep the exact reviewed version pinned while delivery permission can change.
  const current = data?.rows.find((r) => r.id === row?.id) ?? row;
  const deliveryPaused = current && paused(current);
  const matches = (r: WrappedRow) => r.label.toLowerCase().includes(filter.trim().toLowerCase());
  const audience = (data?.rows ?? []).filter((r) => r.state !== "insufficient");
  const short = (data?.rows ?? []).filter(
    (r) => r.state === "insufficient" && matches(r) && (view !== "group" || r.group),
  );
  const other = (r: WrappedRow) => !!r.otherReason;
  const recommended = (r: WrappedRow) => !other(r) && r.yearDays > 0;
  const delivered = audience.filter((r) => r.deliveredMs !== null).length;
  const needsAttention = (r: WrappedRow) => r.state === "failed" || !!r.review?.failure;
  const views = [
    ["all", "All", audience.length],
    ["recommended", "Recommended", audience.filter(recommended).length],
    ["more", "More chats", audience.filter(other).length],
    ["unsent", "Not sent", audience.length - delivered],
    ["review", "To review", audience.filter((r) => r.review).length],
    ["attention", "Needs attention", audience.filter(needsAttention).length],
    ["paused", "Paused", audience.filter(paused).length],
    ["waiting", "Waiting", audience.filter((r) => r.state === "waiting").length],
    ["delivered", "Sent", delivered],
    ["group", "Groups", audience.filter((r) => r.group).length],
  ] as const;
  const rows = audience.filter(
    (r) =>
      matches(r) &&
      (view === "all" ||
        (view === "recommended" && recommended(r)) ||
        (view === "more" && other(r)) ||
        (view === "attention" && needsAttention(r)) ||
        (view === "paused" && paused(r)) ||
        (view === "group" && r.group) ||
        (view === "unsent" && !r.deliveredMs) ||
        view === r.state),
  );
  const available = (r: WrappedRow) =>
    (r.state === "available" || r.state === "failed") && !(automatic && paused(r));
  const visible = rows.filter((r) => available(r) && recommended(r)).map((r) => r.id);
  const chosen = audience.filter((r) => available(r) && selected.includes(r.id));
  const allVisible = visible.length > 0 && visible.every((id) => selected.includes(id));
  const batch = useMutation({
    mutationFn: async () => {
      const results = await Promise.allSettled(
        chosen.map((r) =>
          api(`/api/wrapped/${year}/${r.id}`, {
            method: "POST",
            body: automatic
              ? {
                  action: "auto",
                  ...activityChoice(r),
                  theme: autoTheme,
                  when: r.proactive && autoSchedule ? "direct" : "reply",
                }
              : { action: "draft", ...activityChoice(r) },
          }),
        ),
      );
      const failed = chosen.filter((_, i) => results[i].status === "rejected");
      setSelected(failed.map((r) => r.id));
      if (failed.length)
        throw new Error(
          `Could not queue ${failed.map((r) => r.label).join(", ")}. Check their status.`,
        );
    },
    onSettled: () => void refetch(),
  });
  const title = {
    draft: row ? draftAction(row, automatic) : "Create draft",
    approve: "Approve delivery",
    withdraw: "Take down page",
    discard: "Discard draft",
  };
  return (
    <div>
      <PageHeader
        title="Wrapped"
        description="Each chat’s Edmund directs its own year in review."
        actions={
          <select
            aria-label="Year"
            className="rounded-md border border-border bg-card px-3 py-2 text-sm"
            value={year}
            disabled={batch.isPending}
            onChange={(e) => {
              setYear(Number(e.target.value));
              setSelected([]);
              batch.reset();
            }}
          >
            {[currentYear, currentYear - 1, currentYear - 2].map((y) => (
              <option key={y}>{y}</option>
            ))}
          </select>
        }
      />
      <div className="mb-5 rounded-2xl border border-border bg-card p-4 sm:p-5">
        <div className="flex flex-wrap gap-2 items-center">
          <h2 className="mr-2 hidden sm:flex items-center gap-2 font-semibold text-sm">
            <Gift size={18} className="text-accent" />
            Delivery
          </h2>
          <Button
            className="max-sm:flex-1 max-sm:px-1"
            aria-pressed={!automatic}
            variant={automatic ? "ghost" : "secondary"}
            disabled={batch.isPending}
            onClick={() => setAutomatic(false)}
          >
            Drafts only
          </Button>
          <Button
            className="max-sm:flex-[1.5] max-sm:px-1"
            aria-pressed={automatic}
            variant={automatic ? "secondary" : "ghost"}
            disabled={batch.isPending}
            onClick={() => setAutomatic(true)}
          >
            Automatic delivery
          </Button>
          {automatic ? (
            <>
              <select
                aria-label="Automatic design"
                className="border border-border rounded-md bg-bg text-sm p-2 max-sm:w-full"
                value={autoTheme}
                onChange={(e) => setAutoTheme(e.target.value as WrappedTheme)}
                disabled={batch.isPending}
              >
                {(Object.keys(themes) as WrappedTheme[]).map((t) => (
                  <option key={t} value={t}>
                    {themes[t]}
                  </option>
                ))}
              </select>
              <select
                aria-label="Automatic delivery timing"
                className="border border-border rounded-md bg-bg text-sm p-2 max-sm:w-full"
                value={autoSchedule ? "scheduled" : "reply"}
                onChange={(e) => setAutoSchedule(e.target.value === "scheduled")}
                disabled={batch.isPending}
              >
                <option value="scheduled">Active hours where enabled</option>
                <option value="reply">Replies only</option>
              </select>
            </>
          ) : null}
        </div>
        <p className="mt-2 text-sm text-muted">
          {automatic
            ? "Edmund checks each story and queues it automatically. Chats with proactive messages off get replies only. Anyone with the link can read it."
            : "Edmund writes and checks each story. You decide whether to send it."}
        </p>
        {chosen.length ? (
          <p className="mt-2 text-sm break-words">
            Selected · {chosen.map((r) => r.label).join(", ")}
          </p>
        ) : null}
      </div>
      {error ? <p className="text-danger text-sm">{error.message}</p> : null}
      {!data && !error ? <p>Checking activity…</p> : null}
      {data ? (
        <div className="mb-4 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex gap-1 flex-wrap">
            {views.map(([id, label, count]) => (
              <Button
                key={id}
                size="sm"
                variant={view === id ? "secondary" : "ghost"}
                aria-pressed={view === id}
                onClick={() => setView(id)}
              >
                {label} · {count}
              </Button>
            ))}
          </div>
          {chosen.length ? (
            <div className="flex items-center gap-2">
              <Button variant="ghost" disabled={batch.isPending} onClick={() => setSelected([])}>
                Clear
              </Button>
              <Button variant="primary" disabled={batch.isPending} onClick={() => batch.mutate()}>
                {automatic
                  ? `Run and queue ${chosen.length}`
                  : `Create ${chosen.length} ${chosen.length === 1 ? "draft" : "drafts"}`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {batch.error ? <p className="text-sm mb-4 text-danger">{batch.error.message}</p> : null}
      {data ? (
        <Card>
          <CardBody>
            <div className="flex flex-wrap gap-4 items-center justify-between">
              <div className="flex-1 min-w-52">
                <h2 className="font-semibold">Chats · {year}</h2>
                <p className="text-muted text-sm hidden sm:block">
                  {view === "more"
                    ? "Pick chats individually. The same checks apply."
                    : `Recommended chats have ${data.minimum} active days in the last ${data.window}, ${data.tenure} days of history and three active months in ${year}.`}{" "}
                  Only mentions of Edmund count in groups.
                </p>
              </div>
              <div className="relative w-full sm:w-64 shrink-0">
                <Search
                  size={16}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-muted pointer-events-none"
                />
                <Input
                  type="search"
                  placeholder="Find a person or group"
                  aria-label="Find a chat"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  className="pl-9"
                />
              </div>
            </div>
            <details className="sm:hidden mt-3 text-xs text-muted">
              <summary className="font-medium cursor-pointer">How chats are selected</summary>
              <p className="pt-1">
                Edmund recommends chats with {data.minimum} active days in the last {data.window},{" "}
                {data.tenure} days of history and three active months in {year}. Pick others under
                More chats. Groups count mentions of Edmund.
              </p>
            </details>
            {visible.length > 0 ? (
              <label className="mt-5 flex items-center gap-3 text-sm text-muted">
                <input
                  type="checkbox"
                  disabled={!visible.length || batch.isPending}
                  checked={allVisible}
                  onChange={() =>
                    setSelected(
                      allVisible
                        ? selected.filter((id) => !visible.includes(id))
                        : [...new Set([...selected, ...visible])],
                    )
                  }
                />
                Select all recommended in this list ({visible.length})
              </label>
            ) : null}
            <div className="mt-3 divide-y divide-border border-t border-border">
              {rows?.map((r) => (
                <div
                  key={r.id}
                  className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-2 items-center py-4 lg:grid-cols-[auto_minmax(0,1fr)_minmax(10rem,0.85fr)_11rem]"
                >
                  <input
                    type="checkbox"
                    aria-label={`Select ${r.label}`}
                    disabled={!available(r) || batch.isPending}
                    checked={available(r) && selected.includes(r.id)}
                    onChange={() =>
                      setSelected(
                        selected.includes(r.id)
                          ? selected.filter((id) => id !== r.id)
                          : [...selected, r.id],
                      )
                    }
                  />
                  <div className="flex gap-3 items-center min-w-0">
                    <div className="hidden sm:grid size-10 shrink-0 place-items-center rounded-full bg-bg text-muted">
                      {r.group ? <UsersRound size={19} /> : <UserRound size={19} />}
                    </div>
                    <div className="min-w-0">
                      <h3 className="font-medium break-words">{r.label}</h3>
                      <p className="text-xs sm:text-sm text-muted">
                        {r.channel} · {r.group ? "Group" : "Direct"} ·{" "}
                        {r.yearDays ? `${r.yearDays} days in ${year}` : "Past recipient"}
                      </p>
                    </div>
                  </div>
                  <div className="col-start-2 row-start-2 col-span-2 lg:col-auto lg:row-auto min-w-0 text-sm">
                    {r.state === "failed" || busy(r) ? (
                      <div
                        className={r.state === "failed" ? "text-danger break-words" : "text-muted"}
                      >
                        {r.progress ? (
                          <div className="mb-1.5">
                            <div className="flex justify-between gap-2 font-medium text-foreground">
                              <span>{r.progress.phase}</span>
                              <span className="text-muted tabular-nums">
                                {r.progress.current} of {r.progress.total}
                              </span>
                            </div>
                            <progress
                              className="w-full h-1.5 block mt-1 mb-1.5 accent-accent"
                              aria-label={r.progress.phase}
                              value={r.progress.current}
                              max={r.progress.total}
                            />
                            <span className="text-xs">Edmund · {r.progress.director}</span>
                          </div>
                        ) : null}
                        {r.detail}
                        {r.reused ? (
                          <p className="mt-1 text-xs text-muted">
                            Reused {r.reused} saved {r.reused === 1 ? "step" : "steps"}
                          </p>
                        ) : null}
                      </div>
                    ) : (
                      <Badge
                        tone={
                          r.state === "delivered"
                            ? "ok"
                            : r.state === "review"
                              ? "accent"
                              : r.state === "waiting"
                                ? "warn"
                                : r.otherReason
                                  ? "neutral"
                                  : "ok"
                        }
                      >
                        {r.detail}
                      </Badge>
                    )}
                    {paused(r) ? (
                      <p className="mt-1 text-xs text-muted">
                        {pauseMessage(r)}
                        {automatic && (r.state === "available" || r.state === "failed")
                          ? " Switch to Drafts only to prepare it now."
                          : ""}
                      </p>
                    ) : null}
                    {r.otherReason && r.state === "available" ? (
                      <p className="mt-1 text-xs text-muted">{r.otherReason}</p>
                    ) : null}
                    {r.review?.failure ? (
                      <p className="mt-1 text-xs text-danger break-words">
                        Delivery blocked · {r.review.failure}
                      </p>
                    ) : null}
                    {r.review ? (
                      <p className="mt-1 text-xs text-muted">
                        {r.review.months.length} months represented
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-col sm:flex-row flex-wrap justify-end gap-2 col-start-3 row-start-1 lg:col-auto lg:row-auto">
                    {busy(r) ? (
                      <Link
                        className="text-sm font-semibold text-accent hover:underline"
                        to={`/logs?tag=wrapped&q=${year}%2F${r.id.slice(0, 8)}`}
                      >
                        Live logs
                      </Link>
                    ) : null}
                    {r.review ? (
                      <>
                        <Button onClick={() => open(r, "discard")} variant="ghost">
                          Discard
                        </Button>
                        <Button onClick={() => open(r, "approve")} variant="primary">
                          Review
                        </Button>
                      </>
                    ) : null}
                    {r.resumable ? (
                      <Button variant="ghost" onClick={() => open(r, "discard")}>
                        Discard
                      </Button>
                    ) : null}
                    {r.state === "available" || r.state === "failed" ? (
                      <Button
                        className="max-sm:text-xs max-sm:px-2"
                        disabled={!available(r)}
                        onClick={() => open(r, "draft")}
                      >
                        {draftAction(r, automatic)}
                      </Button>
                    ) : null}
                    {(r.state === "waiting" || r.state === "delivered") && !r.withdrawn ? (
                      <Button onClick={() => open(r, "withdraw")}>Take down</Button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
            {!rows.length ? (
              <p className="text-sm text-muted py-6">
                {view === "all"
                  ? `No matching Edmund chats with enough history in ${year}. Chats that opted out are excluded.`
                  : "No matches in this view."}{" "}
                {view !== "all" ? (
                  <button
                    type="button"
                    className="text-accent underline"
                    onClick={() => setView("all")}
                  >
                    Search all chats
                  </button>
                ) : null}
              </p>
            ) : null}
            {short.length && ["more", "all", "group"].includes(view) ? (
              <details
                className="border-t border-border py-3 text-sm text-muted"
                open={!!filter.trim()}
              >
                <summary className="cursor-pointer font-medium">
                  Too little history · {short.length}
                </summary>
                <p className="my-2">
                  A story needs six usable messages across at least three days in {year}. These
                  chats have less.
                </p>
                {short.map((r) => (
                  <div key={r.id} className="flex items-center justify-between gap-3 py-1.5">
                    <span className="break-words min-w-0">{r.label}</span>
                    <span className="shrink-0">
                      {r.yearDays} {r.yearDays === 1 ? "day" : "days"}
                    </span>
                  </div>
                ))}
              </details>
            ) : null}
            <p className="mt-4 border-t border-border pt-4 text-xs text-muted">
              This list includes people and groups who used Edmund in {year}. Opted-out chats are
              excluded. A pause ends when the chat writes back or the time shown passes. Sent means
              the link appeared in an outgoing message.
            </p>
          </CardBody>
        </Card>
      ) : null}
      {row && action ? (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !submit.isPending) setSelection(null);
          }}
          title={`${title[action]} · ${row.label}`}
          description={
            row.group
              ? "Only this group’s shared material and messages to Edmund are used."
              : "Only this person’s own conversation, memories and projects are used."
          }
          footer={
            <>
              <Button onClick={() => setSelection(null)} disabled={submit.isPending}>
                Cancel
              </Button>
              <Button
                variant={action === "withdraw" || action === "discard" ? "danger" : "primary"}
                disabled={
                  submit.isPending ||
                  (action === "approve" && (!checked || deliveryPaused)) ||
                  (action === "draft" && automatic && deliveryPaused)
                }
                onClick={() => submit.mutate()}
              >
                {submit.isPending
                  ? "Starting…"
                  : action === "approve"
                    ? when === "reply"
                      ? "Approve for a reply"
                      : "Approve and queue"
                    : title[action]}
              </Button>
            </>
          }
        >
          <div className="space-y-4 text-sm">
            {current && deliveryPaused && (action === "draft" || action === "approve") ? (
              <p className="rounded-lg bg-bg p-3">
                {pauseMessage(current)} You can prepare and review a private draft while delivery is
                paused.
              </p>
            ) : null}
            {action === "draft" ? (
              <>
                {row.resumable ? (
                  <p className="rounded-lg bg-bg p-3">
                    Edmund will check the saved year study and continue from the last usable step.
                    If the study no longer matches, the run will stop before spending more on
                    research.
                  </p>
                ) : null}
                {row.otherReason ? (
                  <p className="rounded-lg bg-bg p-3">
                    {row.otherReason}. You chose this chat for {year} only. Edmund will skip it if
                    the messages don’t support a story.
                  </p>
                ) : null}
                <p>
                  This chat’s Edmund studies the available {year} history, assigns questions to
                  researchers and weighs their findings before writing. A separate editor checks the
                  evidence. All three designs get a phone-sized browser test. This uses the personal
                  page budget and can take several minutes.
                </p>
                {automatic ? (
                  <p>
                    After checks pass, queue {themes[autoTheme]}{" "}
                    {row.proactive && autoSchedule ? "during active hours" : "for a natural reply"}{" "}
                    without manual review. Anyone with the link can read it.
                  </p>
                ) : null}
                <label className="block">
                  {row.resumable
                    ? "Leave blank to keep the original instructions. Changing them restarts direction and writing."
                    : "Anything to look for or leave out? (optional)"}
                  <textarea
                    maxLength={400}
                    value={direction}
                    onChange={(e) => setDirection(e.target.value)}
                    className="mt-2 w-full bg-bg border border-border p-3 rounded-md"
                    rows={3}
                  />
                </label>
              </>
            ) : null}
            {action === "approve" && row.review ? (
              <>
                {row.review.failure ? <p className="text-danger">{row.review.failure}</p> : null}
                {row.review.research ? (
                  <div className="rounded-md border border-border p-3 text-sm">
                    <strong>Year reviewed</strong>
                    {row.review.research.director ? (
                      <p>Directed by this chat’s Edmund · {row.review.research.director}</p>
                    ) : null}
                    {row.review.research.investigations ? (
                      <p>
                        {row.review.research.investigations}{" "}
                        {row.review.research.investigations === 1
                          ? "investigation"
                          : "investigations"}{" "}
                        checked
                        {row.review.research.followUp ? " including a follow-up" : ""}
                      </p>
                    ) : null}
                    {row.review.research.activeMonths ? (
                      <p>
                        Research cites {row.review.research.researchedMonths} of{" "}
                        {row.review.research.activeMonths} active months
                      </p>
                    ) : null}
                    <p>
                      {row.review.research.messages.toLocaleString()} usable messages across{" "}
                      {row.review.research.days} active days
                    </p>
                    <p>
                      {row.review.research.searches} search calls · {row.review.research.exchanges}{" "}
                      moments revisited · {row.review.research.cited} sources in the research notes
                    </p>
                  </div>
                ) : null}
                <p>
                  Story and phone checks passed. The story includes messages from{" "}
                  {row.review.months
                    .map((m) => new Date(`${m}-15`).toLocaleDateString("en-US", { month: "short" }))
                    .join(", ")}
                  .
                </p>
                <div className="flex flex-wrap gap-2">
                  {(Object.keys(themes) as WrappedTheme[]).map((key) => (
                    <Button
                      key={key}
                      aria-pressed={theme === key}
                      variant={theme === key ? "primary" : "secondary"}
                      onClick={() => {
                        if (theme === key) return;
                        setTheme(key);
                        setChecked(false);
                      }}
                    >
                      {themes[key]}
                    </Button>
                  ))}
                </div>
                <a
                  className="block text-accent underline"
                  href={`/api/wrapped/${year}/${row.id}/${theme}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open {themes[theme]} in a new tab
                </a>
                <div>
                  <p className="text-muted mb-2">Messages link preview</p>
                  <figure className="max-w-xs overflow-hidden rounded-2xl border border-border bg-bg">
                    <img
                      src={`/api/wrapped/${year}/${row.id}/${theme}/card.jpg?v=${row.review.versions[theme]}`}
                      alt={row.review.card.alt}
                      className="aspect-[1200/630] w-full"
                    />
                    <figcaption className="px-3 py-2">
                      <p className="font-medium">{row.review.card.title}</p>
                      <p className="text-muted text-xs mt-1">{row.review.card.description}</p>
                    </figcaption>
                  </figure>
                </div>
                <p className="text-muted">Suggested message</p>
                <p>{row.review.invitation}</p>
                <label className="block">
                  When to offer the link
                  <select
                    className="block w-full mt-2 border rounded-md bg-bg border-border p-2"
                    value={when}
                    disabled={deliveryPaused}
                    onChange={(e) => setWhen(e.target.value as typeof when)}
                  >
                    <option value="reply">When it fits a reply</option>
                    {row.proactive ? (
                      <>
                        <option value="direct">Schedule in their active hours</option>
                        <option value="now">Right away</option>
                      </>
                    ) : null}
                  </select>
                </label>
                {when === "now" && !deliveryPaused ? (
                  <output className="block text-muted">
                    Queue the offer as soon as final checks pass, even outside active hours.
                  </output>
                ) : null}
                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 hover:bg-bg focus-within:border-accent">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-5"
                    checked={checked}
                    onChange={(e) => setChecked(e.target.checked)}
                  />
                  <span>
                    <span className="block font-semibold">
                      I reviewed {themes[theme]} and its link preview.
                    </span>
                    <span className="mt-1 block text-muted">
                      The story and illustrations are accurate and suitable for{" "}
                      {row.group ? "everyone in this group" : "this person"}. Anyone with the link
                      can read it.
                    </span>
                  </span>
                </label>
              </>
            ) : null}
            {action === "withdraw" ? (
              <p>The link will stop working. This cannot recall a message already delivered.</p>
            ) : null}
            {action === "discard" ? (
              <p>This removes the unpublished story and previews for {year}.</p>
            ) : null}
            {submit.error ? <p className="text-danger">{submit.error.message}</p> : null}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

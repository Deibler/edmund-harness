import { api } from "@/lib/api";
import type { BnDetail, BnHours, BnOverview, BnRunDto } from "@api/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

const base = (sessionKey: string) => `/api/brownnose/${encodeURIComponent(sessionKey)}`;

/** While something is in motion the page asks again every few seconds, so
 *  each stage shows up as it happens; otherwise it idles. */
const LIVE_MS = 2_500;

/** Every chat, the last 7 days, what is queued, what went out, and the runs
 *  started from the dashboard. */
export function useBrownNoseOverview() {
  return useQuery({
    queryKey: ["brownnose", "overview"],
    queryFn: () => api<BnOverview>("/api/brownnose"),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.live) ? LIVE_MS : 15_000),
  });
}

export function useBrownNoseDetail(sessionKey: string | null) {
  return useQuery({
    queryKey: ["brownnose", "detail", sessionKey],
    enabled: !!sessionKey,
    queryFn: () => api<BnDetail>(base(sessionKey!)),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.live) ? LIVE_MS : 10_000),
  });
}

function useRefresh() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ["brownnose"] });
}

/**
 * Force a brownnose: the ghost prepares it as it always does and it IS
 * sent. Answers at once with the run; the pages then follow it.
 */
export function useForce() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (v: { sessionKey: string; nudge?: string; when: "now" | "ghost" }) =>
      api<{ run: BnRunDto }>(`${base(v.sessionKey)}/force`, {
        method: "POST",
        body: { nudge: v.nudge, when: v.when },
      }),
    onSettled: refresh,
  });
}

/** Ask the ghost to look now. It may say no, as on any look of its own. */
export function useAsk() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (sessionKey: string) =>
      api<{ run: BnRunDto }>(`${base(sessionKey)}/ask`, { method: "POST" }),
    onSettled: refresh,
  });
}

export function useDismissRun() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (runId: string) =>
      api(`/api/brownnose/runs/${encodeURIComponent(runId)}/dismiss`, { method: "POST" }),
    onSettled: refresh,
  });
}

export function useEnable() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (sessionKey: string) => api(`${base(sessionKey)}/enable`, { method: "POST" }),
    onSettled: refresh,
  });
}

export function useDisable() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (v: { sessionKey: string; reason?: string }) =>
      api(`${base(v.sessionKey)}/disable`, {
        method: "POST",
        body: { reason: v.reason ?? "dashboard" },
      }),
    onSettled: refresh,
  });
}

export function useReset() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (sessionKey: string) => api(`${base(sessionKey)}/reset`, { method: "POST" }),
    onSettled: refresh,
  });
}

export function useClearSnooze() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (sessionKey: string) => api(`${base(sessionKey)}/snooze/clear`, { method: "POST" }),
    onSettled: refresh,
  });
}

type QueuedRef = { sessionKey: string; jobId: string };
const queuedPath = (v: QueuedRef) => `${base(v.sessionKey)}/queued/${encodeURIComponent(v.jobId)}`;

/** Cancel a queued message. It is never sent. */
export function useCancelQueued() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (v: QueuedRef) => api(`${queuedPath(v)}/cancel`, { method: "POST" }),
    onSettled: refresh,
  });
}

/** Send a queued message now, whatever pacing would have said. */
export function useSendNow() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (v: QueuedRef) =>
      api<{ ok: boolean; nextFireMs: number }>(`${queuedPath(v)}/send-now`, { method: "POST" }),
    onSettled: refresh,
  });
}

/** Move a queued message to another time (its expiry is extended if needed). */
export function useRescheduleQueued() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (v: QueuedRef & { atMs: number }) =>
      api<{ ok: boolean; nextFireMs: number; expiryExtended: boolean }>(
        `${queuedPath(v)}/reschedule`,
        { method: "POST", body: { atMs: v.atMs } },
      ),
    onSettled: refresh,
  });
}

/** Replace a chat's allowed hours (and optionally its timezone). */
export function useSetHours() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (v: { sessionKey: string; activeHours: BnHours; timezone?: string }) =>
      api(`${base(v.sessionKey)}/hours`, {
        method: "POST",
        body: { activeHours: v.activeHours, timezone: v.timezone },
      }),
    onSettled: refresh,
  });
}

/** The time, re-read every second while `active`: for a run's elapsed clock. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

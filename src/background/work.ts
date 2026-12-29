/**
 * Everything the assistant has running in the background, in one list.
 *
 * Sub-agents and tool jobs are kept in two stores because they are run in two
 * ways. Anyone who asks "what are you working on?" (the person, the model,
 * the operator at a terminal or on the dashboard) means both.
 */
import { isWaiting } from "../agents/capacity.ts";
import type { AgentStore } from "../agents/store.ts";
import type { Agent } from "../agents/types.ts";
import type { BgJob, BgJobStore } from "./store.ts";

export type WorkState = "waiting" | "running" | "done" | "failed" | "canceled";

export type WorkItem = {
  kind: "agent" | "tool";
  id: string;
  sessionKey: string;
  /** What it is for: an agent's title or task, a tool job's tool. */
  what: string;
  state: WorkState;
  /** Beside `state`: a helper's name, role and job, why it stopped. */
  name: string | null;
  role: string | null;
  teamId: string | null;
  engine: string | null;
  note: string | null;
  startedAt: number;
  finishedAt: number | null;
};

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function agentWork(a: Agent): WorkItem {
  return {
    kind: "agent",
    id: a.id,
    sessionKey: a.parentSessionKey,
    what: a.title ?? oneLine(a.task),
    state: isWaiting(a) ? "waiting" : a.status === "pending" ? "running" : a.status,
    name: a.name,
    role: a.role,
    teamId: a.teamId,
    engine: a.engine,
    note: a.stopReason,
    startedAt: a.queuedAt ?? a.spawnedAt,
    finishedAt: a.finishedAt,
  };
}

function toolWork(j: BgJob): WorkItem {
  return {
    kind: "tool",
    id: j.id,
    sessionKey: j.sessionKey,
    what: j.toolName,
    state: j.status === "pending" ? "running" : j.status,
    name: null,
    role: null,
    teamId: null,
    engine: null,
    note: j.errorText ? oneLine(j.errorText) : null,
    startedAt: j.createdAt,
    finishedAt: j.finishedAt,
  };
}

export type WorkStores = {
  agents: Pick<AgentStore, "list">;
  jobs: Pick<BgJobStore, "list">;
};

/** Newest first. `within` is a conversation and its tasks; without it, everyone's. */
export function listWork(
  stores: WorkStores,
  filter: { within?: string; state?: WorkState; active?: boolean; limit?: number } = {},
): WorkItem[] {
  const limit = filter.limit ?? 50;
  // A state is worked out from more than the stored status, so it is applied
  // after reading; the most recent few hundred cover any screen.
  const read = filter.state || filter.active ? Math.max(limit, 500) : limit;
  const items = [
    ...stores.agents.list({ within: filter.within, limit: read }).map(agentWork),
    ...stores.jobs.list({ within: filter.within, limit: read }).map(toolWork),
  ];
  return items
    .filter((w) => !filter.state || w.state === filter.state)
    .filter((w) => !filter.active || w.state === "running" || w.state === "waiting")
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, limit);
}

export function workTotals(items: WorkItem[]): { running: number; waiting: number } {
  return {
    running: items.filter((w) => w.state === "running").length,
    waiting: items.filter((w) => w.state === "waiting").length,
  };
}

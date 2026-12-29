import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/Button";
import { AgentTable } from "@/features/agents/AgentTable";
import { useAgents } from "@/features/agents/useAgents";
import { BgJobTable } from "@/features/bgjobs/BgJobTable";
import { useBgJobs } from "@/features/bgjobs/useBgJobs";
import { useState } from "react";

const FILTERS = ["all", "active", "done", "failed", "canceled"] as const;
type Filter = (typeof FILTERS)[number];

const active = (status: string) => status === "running" || status === "pending";
const shown = (filter: Filter, status: string) =>
  filter === "all" || (filter === "active" ? active(status) : status === filter);

/** Everything the assistant has running in the background, on one page. */
export function BackgroundPage() {
  const [filter, setFilter] = useState<Filter>("all");
  const agentsQuery = useAgents();
  const jobsQuery = useBgJobs();
  const agents = agentsQuery.data?.agents ?? [];
  const jobs = jobsQuery.data?.jobs ?? [];
  const waiting = agents.filter((a) => a.waiting).length;
  const running =
    agents.filter((a) => active(a.status)).length -
    waiting +
    jobs.filter((j) => active(j.status)).length;
  return (
    <div>
      <PageHeader
        title="Background work"
        description={`${running} running, ${waiting} waiting for a place. Expand an agent for its result and log.`}
        actions={
          <div className="flex flex-wrap gap-1">
            {FILTERS.map((f) => (
              <Button
                key={f}
                size="sm"
                variant={filter === f ? "primary" : "secondary"}
                onClick={() => setFilter(f)}
              >
                {f[0]!.toUpperCase() + f.slice(1)}
              </Button>
            ))}
          </div>
        }
      />
      <h2 className="text-sm font-medium mb-2">Sub-agents</h2>
      {agentsQuery.isLoading ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : (
        <AgentTable agents={agents.filter((a) => shown(filter, a.status))} />
      )}
      <h2 className="text-sm font-medium mt-6 mb-2">Tool jobs</h2>
      {jobsQuery.isLoading ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : (
        <BgJobTable jobs={jobs.filter((j) => shown(filter, j.status))} />
      )}
    </div>
  );
}

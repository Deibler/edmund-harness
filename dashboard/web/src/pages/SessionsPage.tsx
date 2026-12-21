import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { SessionTable } from "@/features/sessions/SessionTable";
import { useSessions } from "@/features/sessions/useSessions";
import { useMemo, useState } from "react";

export function SessionsPage() {
  const { data, isLoading, error, refetch } = useSessions();
  const [kind, setKind] = useState("All");
  const [q, setQ] = useState("");
  const filtered = useMemo(() => {
    const rows = (data?.sessions ?? []).filter(
      (s) => kind === "All" || (kind === "Groups" ? s.isGroup : !s.isGroup),
    );
    if (!q.trim()) return rows;
    const needle = q.toLowerCase();
    return rows.filter(
      (s) => s.label.toLowerCase().includes(needle) || s.sessionKey.toLowerCase().includes(needle),
    );
  }, [data, q, kind]);
  return (
    <div>
      <PageHeader
        title="Sessions"
        description="Find a conversation and inspect its messages, schedules, agents and media."
        actions={
          <Input
            type="search"
            aria-label="Find a session"
            placeholder="Name or handle"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="min-w-[min(18rem,75vw)]"
          />
        }
      />
      <div className="mb-4 flex items-center flex-wrap gap-1">
        {["All", "Direct", "Groups"].map((label) => (
          <Button
            key={label}
            size="sm"
            variant={kind === label ? "secondary" : "ghost"}
            aria-pressed={kind === label}
            onClick={() => setKind(label)}
          >
            {label}
          </Button>
        ))}
        <span className="ml-auto text-sm text-muted">
          {filtered.length} {filtered.length === 1 ? "session" : "sessions"}
        </span>
      </div>
      {error ? (
        <Button onClick={() => void refetch()}>Couldn’t load sessions. Retry</Button>
      ) : isLoading ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : (
        <Card>
          {!filtered.length && (q || kind !== "All") ? (
            <p className="p-5 text-sm text-muted">No sessions match these filters.</p>
          ) : (
            <SessionTable sessions={filtered} />
          )}
        </Card>
      )}
    </div>
  );
}

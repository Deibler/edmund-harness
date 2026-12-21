import { Badge } from "@/components/ui/Badge";
import { Table, Td, Th, Thead, Tr } from "@/components/ui/Table";
import { relativeTime } from "@/lib/time";
import type { SessionSummary } from "@api/types";
import { Link } from "react-router-dom";

export function SessionTable({ sessions }: { sessions: SessionSummary[] }) {
  if (sessions.length === 0) {
    return (
      <p className="p-5 text-sm text-muted">
        No sessions yet — send the assistant a message from iMessage.
      </p>
    );
  }
  return (
    <>
      <ul className="md:hidden divide-y divide-border">
        {sessions.map((s) => (
          <li key={s.sessionKey}>
            <Link
              to={`/sessions/${encodeURIComponent(s.sessionKey)}`}
              className="block px-4 py-3 hover:bg-bg"
            >
              <div className="flex gap-2 justify-between items-center">
                <span className="text-sm font-semibold truncate">{s.label}</span>
                <Badge tone={s.isGroup ? "accent" : "neutral"}>
                  {s.isGroup ? "Group" : "Direct"}
                </Badge>
              </div>
              <p className="truncate text-muted text-xs mt-1">{s.sessionKey}</p>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs mt-2">
                <span>Received {relativeTime(s.lastInboundMs)}</span>
                <span>Sent {relativeTime(s.lastOutboundMs)}</span>
                {s.activeCrons > 0 ? <span>Schedules · {s.activeCrons}</span> : null}
                {s.activeAgents > 0 ? <span>Agents · {s.activeAgents}</span> : null}
              </div>
            </Link>
          </li>
        ))}
      </ul>
      <div className="hidden md:block">
        <Table>
          <Thead>
            <Tr>
              <Th>Session</Th>
              <Th>Kind</Th>
              <Th>Last inbound</Th>
              <Th>Last outbound</Th>
              <Th>Crons</Th>
              <Th>Agents</Th>
            </Tr>
          </Thead>
          <tbody>
            {sessions.map((s) => (
              <Tr key={s.sessionKey}>
                <Td>
                  <Link
                    to={`/sessions/${encodeURIComponent(s.sessionKey)}`}
                    className="block truncate max-w-[min(24rem,23vw)] text-fg hover:text-accent font-semibold"
                  >
                    {s.label}
                  </Link>
                  <div className="text-xs text-muted font-mono truncate max-w-[min(24rem,23vw)]">
                    {s.sessionKey}
                  </div>
                </Td>
                <Td>
                  <Badge tone={s.isGroup ? "accent" : "neutral"}>
                    {s.isGroup ? "group" : "dm"}
                  </Badge>
                </Td>
                <Td className="text-muted">{relativeTime(s.lastInboundMs)}</Td>
                <Td className="text-muted">{relativeTime(s.lastOutboundMs)}</Td>
                <Td>{s.activeCrons || <span className="text-muted">—</span>}</Td>
                <Td>{s.activeAgents || <span className="text-muted">—</span>}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </div>
    </>
  );
}

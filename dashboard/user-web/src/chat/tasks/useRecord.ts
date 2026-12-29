import type { AgentEntry, AgentRecord } from "@api/chat/types";
import { useEffect, useState } from "react";
import { get } from "../state/api";

const EVERY_MS = 2_000;

/** Everything an agent said and did: read on from where it was while it works, and once more at its end. */
export function useRecord(id: string, running: boolean): AgentEntry[] | null {
  const [entries, setEntries] = useState<AgentEntry[] | null>(null);
  useEffect(() => {
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let have: AgentEntry[] = [];
    const read = async () => {
      const from = have.length;
      const more = await get<AgentRecord>(`/agents/${id}/record?after=${from}`).catch(() => null);
      if (over) return;
      if (more) {
        // Shorter than before: another record took its place, so it is read from the start.
        have = more.total < from ? [] : [...have, ...more.entries];
        if (more.entries.length > 0 || from === 0) setEntries(have);
      }
      if (running) timer = setTimeout(read, EVERY_MS);
    };
    void read();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [id, running]);
  return entries;
}

import { shortWhen } from "@/lib/time";
import type { JobHelper, JobPage } from "@api/chat/types";
import { useMemo } from "react";
import { useNow } from "../state/now";
import { AgentThread } from "../tasks/AgentThread";
import { useAgent } from "../tasks/useAgent";
import { linesWith } from "./entries";
import { doingOf, isOver, isQuiet, isTurning } from "./words";

/** One helper by itself: what Edmund asked of it, what it said and did, and what he changed on the way. */
export function HelperThread({ job, helper: h }: { job: JobPage; helper: JobHelper }) {
  const { item, thread } = useAgent(h.id);
  const now = useNow(!isOver(h));
  const among = useMemo(() => linesWith(h.id, job.lines), [h.id, job.lines]);
  if (!item || !thread) return null;
  return (
    <AgentThread
      item={item}
      thread={thread}
      among={among}
      before={[h.copy ? "A copy of Edmund" : h.role, startOf(h)].filter(Boolean).join(" · ")}
      doing={
        <>
          {isTurning(h, now) ? <span className="spinner" /> : null} {doingOf(h, now)}
        </>
      }
      quietSince={isQuiet(h, now) ? h.heardMs : null}
    />
  );
}

const startOf = ({ startsWhen, startedMs }: JobHelper) =>
  startsWhen ? `Set to start when ${startsWhen}` : `Sent off ${shortWhen(startedMs)}`;

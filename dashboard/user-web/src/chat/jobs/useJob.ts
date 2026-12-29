import type { AgentPage, JobPage, JobRead } from "@api/chat/types";
import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiError, get } from "../state/api";
import { useResource } from "../state/resource";
import { useSession } from "../state/session";

const EVERY_MS = 2_000;
/** One that is over can be taken up again. */
const OVER_EVERY_MS = 15_000;

/** The job of each helper seen on one. */
const jobOf = new Map<string, string>();

/** A job, read again for as long as it is looked at. Nothing is drawn anew while nothing changes. */
export function useJob(id: string): {
  job: JobPage | null;
  error: string | null;
  /** Something was done to it here: look now. */
  again: () => void;
} {
  const [job, setJob] = useState<JobPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const look = useRef(() => {});
  useEffect(() => {
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tag = "";
    let over = false;
    const read = async () => {
      clearTimeout(timer);
      try {
        const now = await get<JobRead>(`/jobs/${id}?seen=${tag}`);
        if (left) return;
        tag = now.tag;
        if (now.job) {
          over = now.job.endedMs !== null;
          for (const h of now.job.helpers) jobOf.set(h.id, id);
          setJob(now.job);
        }
        setError(null);
      } catch (err) {
        if (left) return;
        setError((err as ApiError).message);
      }
      clearTimeout(timer);
      timer = setTimeout(read, over ? OVER_EVERY_MS : EVERY_MS);
    };
    look.current = () => void read();
    void read();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [id]);
  const again = useCallback(() => look.current(), []);
  return { job, error, again };
}

/** The job a helper is on. Null for one from before there were jobs, undefined until it is known. */
export function useJobOf(helper: string | null): {
  job: string | null | undefined;
  error: string | null;
} {
  const team = useSession((s) => s.work.find((w) => w.id === helper)?.team);
  const known = team?.title ? team.id : jobOf.get(helper ?? "");
  const { data, error } = useResource<AgentPage>(helper && !known ? `/agents/${helper}` : null);
  return { job: known ?? data?.job, error };
}

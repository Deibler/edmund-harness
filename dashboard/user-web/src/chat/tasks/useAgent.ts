import type { AgentPage, WorkItem } from "@api/chat/types";
import { useEffect } from "react";
import { refresh, useResource } from "../state/resource";
import { useSession } from "../state/session";

/** An agent with what was asked and what came of it, read again when it ends. */
export function useAgent(id: string): {
  item: WorkItem | undefined;
  thread: AgentPage | null;
  error: string | null;
} {
  const path = `/agents/${id}`;
  const { data, error } = useResource<AgentPage>(path);
  const item = useSession((s) => s.work.find((w) => w.id === id)) ?? data?.item;
  const status = item?.status;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new status is a reason to read
  useEffect(() => refresh(path), [path, status]);
  return { item, thread: data, error };
}

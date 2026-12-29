import { Empty } from "@/components/PageTitle";
import type { ReactNode } from "react";
import { useResource } from "../state/resource";

/** Something read from the server: shown as soon as it is here, or why it is not. */
export function Loaded<T>({ from, children }: { from: string; children: (data: T) => ReactNode }) {
  const { data, error } = useResource<T>(from);
  if (data) return children(data);
  return error ? <Empty>{error}</Empty> : null;
}

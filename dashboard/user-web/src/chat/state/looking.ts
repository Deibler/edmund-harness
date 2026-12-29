import { useSyncExternalStore } from "react";
import { useCovered } from "./cover";

const listen = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};

/** Someone has the site in front of them: this tab is the open one, and it is not hidden. */
export function useLooking(): boolean {
  const visible = useSyncExternalStore(listen, () => !document.hidden);
  return !useCovered() && visible;
}

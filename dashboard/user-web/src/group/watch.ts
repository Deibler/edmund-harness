import type { GroupRead } from "@api/chat/types";
import { type ApiError, get, whenSignedOut } from "../chat/state/api";
import { groupKey } from "../chat/state/place";
import { session } from "../chat/state/session";

const EVERY_MS = 3_000;

/** Keep what Edmund is doing for the group on the page. It ends when the link does. */
export function watchGroup(): void {
  const ended = () => session.set({ phase: "signed-out" });
  if (!groupKey) {
    ended();
    return;
  }
  whenSignedOut(ended);
  let tag = "";
  const read = async () => {
    try {
      const now = await get<GroupRead>(`/work?seen=${tag}`);
      tag = now.tag;
      if (now.page) {
        const { name, work, doing } = now.page;
        session.set({ group: { name }, work, doing });
      }
      session.set({ phase: "ready", connected: true });
    } catch (err) {
      if ((err as ApiError).status === 401) return;
      session.set({ connected: false });
      if (session.get().phase === "loading") session.set({ phase: "unreachable" });
    }
    setTimeout(read, EVERY_MS);
  };
  void read();
}

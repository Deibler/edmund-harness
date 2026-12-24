import { useSyncExternalStore } from "react";

/** Whether the window has room for something. The same widths are in styles/shell.css. */
function room(query: string): [now: () => boolean, use: () => boolean] {
  const media = matchMedia(query);
  const now = () => media.matches;
  const listen = (change: () => void) => {
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  };
  return [now, () => useSyncExternalStore(listen, now)];
}

/** For things side by side. Without it, it is a phone. */
export const [hasRoom, useRoom] = room("(min-width: 48rem)");

const rooms = new Map<string, () => boolean>();
/** For a width that depends on what is on the page, in rem. */
export function useRoomOf(rem: number): boolean {
  const query = `(min-width: ${rem}rem)`;
  const use = rooms.get(query) ?? room(query)[1];
  rooms.set(query, use);
  return use();
}

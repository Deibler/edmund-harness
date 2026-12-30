import { type Page, type Place, addressOf, jobInPath, keyInLink, readAddress } from "./address";
import { createStore, useStore } from "./store";

/**
 * Where in the site they are. It is kept in the address, so the browser's own
 * back and forward work, and counted, so the page's own arrows know whether
 * there is anywhere to go.
 */

const TOP = "top";

const linked = jobInPath(location.pathname);
/** What signs them in, when they came by a link to a job. It is out of the address before anything else happens. */
export const keyOfLink = linked && keyInLink(location.hash);
if (linked) history.replaceState(history.state, "", addressOf(linked));

const at = (): number => (history.state as { at?: number } | null)?.at ?? 0;
function keptTop(): number {
  try {
    return Math.max(at(), Number(sessionStorage.getItem(TOP)) || 0);
  } catch {
    return at();
  }
}

type Now = Place & {
  /** Which step of the way this is, and the last one there is. */
  at: number;
  top: number;
  /** How often the conversation was gone to, not come back to: it opens at the latest message. */
  came: number;
};
export const place = createStore<Now>({
  ...readAddress(location.hash),
  at: at(),
  top: keptTop(),
  came: 0,
});
export const usePlace = <P>(pick: (s: Now) => P): P => useStore(place, pick);

addEventListener("popstate", () => place.set({ ...readAddress(location.hash), at: at() }));

export function go(page: Page, id: string | null = null): void {
  const now = place.get();
  if (page === "conversation") place.set({ came: now.came + 1 });
  if (now.page === page && now.id === id) return;
  const next = now.at + 1;
  history.pushState({ at: next }, "", addressOf({ page, id }));
  place.set({ page, id, at: next, top: next });
  try {
    sessionStorage.setItem(TOP, String(next));
  } catch {
    // Private browsing: after a reload only Back is offered.
  }
}

/** Look at something else on the same page: the way back leads past it, not through it. */
export function swap(page: Page, id: string): void {
  history.replaceState(history.state, "", addressOf({ page, id }));
  place.set({ page, id });
}

export const back = () => history.back();
export const forward = () => history.forward();

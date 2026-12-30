import {
  OWN,
  type Page,
  type Place,
  addressOf,
  jobInPath,
  keyInLink,
  keyOfGroup,
  ofGroup,
} from "./address";
import { createStore, useStore } from "./store";

/**
 * Where in the site they are. It is kept in the address, so the browser's own
 * back and forward work, and counted, so the page's own arrows know whether
 * there is anywhere to go.
 */

const TOP = "top";

/** The page of a group (group.html), which is only looked at. */
export const isGroupPage = document.documentElement.dataset.site === "group";
/** What opens it. It stays in the address: the page has no other way to know whose it is. */
export const groupKey = isGroupPage ? keyOfGroup(location.hash) : null;
const addresses = groupKey ? ofGroup(groupKey) : OWN;
const here = (): Place => addresses.read(location.pathname, location.hash);

const linked = isGroupPage ? null : jobInPath(location.pathname);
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
  ...here(),
  at: at(),
  top: keptTop(),
  came: 0,
});
export const usePlace = <P>(pick: (s: Now) => P): P => useStore(place, pick);

addEventListener("popstate", () => {
  // Another link was opened over this one, and only what is after the # differs.
  if (isGroupPage && keyOfGroup(location.hash) !== groupKey) return location.reload();
  place.set({ ...here(), at: at() });
});

export function go(page: Page, id: string | null = null): void {
  const now = place.get();
  if (page === "conversation") place.set({ came: now.came + 1 });
  if (now.page === page && now.id === id) return;
  const next = now.at + 1;
  history.pushState({ at: next }, "", addresses.write({ page, id }));
  place.set({ page, id, at: next, top: next });
  try {
    sessionStorage.setItem(TOP, String(next));
  } catch {
    // Private browsing: after a reload only Back is offered.
  }
}

/** Look at something else on the same page: the way back leads past it, not through it. */
export function swap(page: Page, id: string): void {
  history.replaceState(history.state, "", addresses.write({ page, id }));
  place.set({ page, id });
}

export const back = () => history.back();
export const forward = () => history.forward();

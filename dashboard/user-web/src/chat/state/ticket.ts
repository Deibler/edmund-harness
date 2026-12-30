import { keyOfLink } from "./place";
import { session } from "./session";

/**
 * The invitation in the address: `/open#<ticket>`, or the same on a link to a
 * job. The part after # never leaves the browser, and it is taken out of the
 * address and the history before anything else happens.
 */
let ticket: string | null = keyOfLink;

/**
 * Whether to ask before anything else. An invitation by itself always does: the
 * browser may still be signed in as someone else. A link to a job goes straight
 * to the job where somebody is signed in, and its invitation is left unused.
 */
export function takeTicket(): boolean {
  if (location.pathname !== "/open") return false;
  ticket = location.hash.slice(1) || null;
  history.replaceState(null, "", "/");
  if (ticket) session.set({ phase: "signed-out" });
  return ticket !== null;
}

export const heldTicket = () => ticket;
export const dropTicket = () => {
  ticket = null;
};

// Somebody is in, so it was not needed. Kept, it would wait on the page for whoever is there after they sign out.
session.subscribe(() => {
  if (session.get().phase === "ready") dropTicket();
});

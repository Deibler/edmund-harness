import { session } from "./session";

/**
 * The invitation in the address, `/open#<ticket>`. The part after # never
 * leaves the browser, and it is taken out of the address and the history
 * before anything else happens.
 */
let ticket: string | null = null;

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

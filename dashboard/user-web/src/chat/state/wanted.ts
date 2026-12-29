import { place, swap } from "./place";

/**
 * The job somebody came for and could not see, because this browser was not
 * signed in. The way in may be a link in another tab, so it is kept with the
 * browser, for as long as they may still be on their way.
 */
const WANTED = "wanted-job";
const FOR_MS = 60 * 60_000;

/** They are about to be asked to sign in. */
export function keepWanted(): void {
  const { page, id } = place.get();
  if (page !== "job") return;
  try {
    localStorage.setItem(WANTED, JSON.stringify({ id, atMs: Date.now() }));
  } catch {
    // Private browsing: it is still there if they sign in on this very page.
  }
}

/** They are in. */
export function openWanted(): void {
  try {
    const { id, atMs } = JSON.parse(localStorage.getItem(WANTED) ?? "{}") as {
      id?: string;
      atMs?: number;
    };
    localStorage.removeItem(WANTED);
    if (id && Date.now() - (atMs ?? 0) < FOR_MS) swap("job", id);
  } catch {
    // Nothing was kept.
  }
}

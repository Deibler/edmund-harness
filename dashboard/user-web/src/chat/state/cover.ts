import { preferences } from "./preferences";
import { createStore, useStore } from "./store";
import { clearUi } from "./ui";

/**
 * The quick hide: the page becomes a plain page for notes until the person
 * comes back. The conversation stays exactly where it was underneath, out of
 * sight and out of reach of the keyboard, a screen reader or Find.
 */

const KEY = "covered";
const TWICE_MS = 500;

const saved = () => {
  try {
    return sessionStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
};

export const cover = createStore({ covered: saved() });
export const useCovered = (): boolean => useStore(cover, (s) => s.covered);

const PLAIN_ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3 1h7l3 3v11H3z' fill='%23fff' stroke='%23777'/%3E%3Cpath d='M5 7h6M5 9.5h6M5 12h4' stroke='%23999'/%3E%3C/svg%3E";
const OWN_ICON = "/brand/icon.png";

function dress(): void {
  const { covered } = cover.get();
  document.title = covered ? "Notes" : "Edmund";
  document.documentElement.classList.toggle("covered", covered);
  document.querySelector("link[rel=icon]")?.setAttribute("href", covered ? PLAIN_ICON : OWN_ICON);
}

export function setCovered(covered: boolean): void {
  if (covered === cover.get().covered) return;
  cover.set({ covered });
  dress();
  try {
    sessionStorage.setItem(KEY, covered ? "1" : "");
  } catch {
    // Private browsing: it lasts until the page is loaded again.
  }
  if (!covered) return;
  for (const player of document.querySelectorAll<HTMLMediaElement>("video, audio")) player.pause();
  clearUi();
}

const PRESS_MS = 600;
const stop = (e: Event): void => {
  e.preventDefault();
  e.stopPropagation();
};

/** What a press can land on that is for something else: on a phone the search covers the whole bar. */
const TAKES_PRESSES = "button, a, input, [role=dialog], [role=menu]";

/**
 * The hide button works from under the shade of whatever is open. An open
 * search or menu takes the first press outside itself to close, and one press
 * is all there is time for.
 */
function hideThroughShade(e: PointerEvent): void {
  const button = document.querySelector("[data-hide]")?.getBoundingClientRect();
  if (!button || cover.get().covered) return;
  const inside =
    e.clientX >= button.left &&
    e.clientX <= button.right &&
    e.clientY >= button.top &&
    e.clientY <= button.bottom;
  if (!inside || (e.target as Element).closest?.(TAKES_PRESSES)) return;
  stop(e);
  setCovered(true);
  // The click that ends this press lands on the notes, where it would show the page again.
  addEventListener("click", stop, true);
  setTimeout(() => removeEventListener("click", stop, true), PRESS_MS);
}

/** Escape twice hides and shows again. Leaving the window hides too, for those who asked. */
export function startCover(): void {
  dress();
  let last = 0;
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || e.repeat) return;
      const again = e.timeStamp - last < TWICE_MS;
      last = again ? 0 : e.timeStamp;
      if (again) setCovered(!cover.get().covered);
    },
    true,
  );
  document.addEventListener("pointerdown", hideThroughShade, true);
  const left = () => {
    // Pressing inside a framed file also takes the focus from the page.
    if (document.activeElement?.tagName === "IFRAME" && !document.hidden) return;
    if (preferences().hideOnLeave) setCovered(true);
  };
  addEventListener("blur", left);
  document.addEventListener("visibilitychange", () => document.hidden && left());
}

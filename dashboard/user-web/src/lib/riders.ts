import { type Rider, ride } from "./keyboard";

/** The kinds of things a phone's keyboard lifts (keyboard.ts). Each gives back how to stop. */

/** A field to write in: it stands on the keyboard. */
export const rideOn = (el: HTMLElement) =>
  ride({
    el,
    moves: (by) => by,
    lay: (height) => {
      el.style.bottom = height > 0 ? `${height}px` : "";
    },
  });

/** A page that keeps its shape. All of it goes up, or half as far when it stands in the middle. */
export const rideWhole = (el: HTMLElement, part = 1) =>
  ride({
    el,
    moves: (by) => by * part,
    lay: (height) => {
      el.style.translate = height > 0 ? `0 ${-height * part}px` : "";
    },
  });

/**
 * What is scrolled in `view`. Its last line stays over the field, unless there
 * is too little of it to reach that far (chat/thread/follow.ts does the same
 * when the view changes its size).
 */
export function rideScrolled(el: HTMLElement, view: HTMLElement, body: HTMLElement): () => void {
  const moves: Rider["moves"] = (by) => {
    if (by < 0) return -Math.min(-by, view.scrollTop);
    const long = heightOf(body);
    const end = Math.max(0, long - (view.clientHeight - by));
    return Math.max(0, Math.min(by, end - view.scrollTop));
  };
  return ride({
    el,
    moves,
    lay: (height) => {
      el.style.marginBottom = height > 0 ? `${height}px` : "";
    },
  });
}

/** Of what is in it: the element itself is never less than its view. */
function heightOf(body: HTMLElement): number {
  const shown = [...body.children].filter((el) => (el as HTMLElement).offsetHeight > 0);
  const [first, last] = [shown[0], shown.at(-1)];
  if (!first || !last) return 0;
  const { paddingTop, paddingBottom } = getComputedStyle(body);
  const rows = last.getBoundingClientRect().bottom - first.getBoundingClientRect().top;
  return rows + Number.parseFloat(paddingTop) + Number.parseFloat(paddingBottom);
}

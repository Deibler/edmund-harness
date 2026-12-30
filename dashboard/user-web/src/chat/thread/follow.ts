/**
 * Where a conversation stands while more is said. It follows what is new, but
 * never past the start of it, so a long answer is read from its first line.
 * Whoever scrolls away is left where they are, whatever changes around them.
 */

/** Left above the message a turn began with, once it has reached the top. */
const PEEK = 20;
/** A long question gives way to its answer: this much of the view is the answer's. */
const ANSWER = 0.6;
/** As good as at the end. */
const NEAR = 8;
/** How far there has to be to go before a way to the end is offered. */
const FAR = 64;
const GLIDE_MS = 95;
/** While fonts and pictures of the first screen come in, it is put in place without a glide. */
const SETTLE_MS = 1_000;

export type Behind = "no" | "more" | "new";
export type Added = {
  /** They wrote it themselves, on this page. */
  sentHere: boolean;
  /** It is the reply that was being written until now. */
  written: boolean;
};
export type Follow = {
  /** Something was added at the end, beginning with this row. */
  arrived: (row: HTMLElement, added: Added) => void;
  toEnd: () => void;
  /** The same, at once: they are only now looking. */
  openAtEnd: () => void;
  close: () => void;
};

/**
 * How far down to stand: at the end, but never past `row`, and never back up.
 * All in pixels from the top of the conversation, `height` that of the view.
 */
export function standAt(
  { at, end, height }: { at: number; end: number; height: number },
  row: { top: number; height: number } | null,
): number {
  if (!row) return end;
  const line = Math.max(row.top - PEEK, row.top + row.height - height * (1 - ANSWER));
  return Math.min(end, Math.max(line, at));
}

const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function follow(
  view: HTMLElement,
  body: HTMLElement,
  tell: (behind: Behind) => void,
  /** Where it opens. None: at the end. */
  first: HTMLElement | null = null,
): Follow {
  const began = performance.now();
  // It is never moved back up, so it has to be up there to begin with.
  if (first) view.scrollTop = 0;
  let following = true;
  /** The row that is not scrolled past. None: the end itself is followed. */
  let cap = first;
  let height = view.clientHeight;
  let at = view.scrollTop;
  let frame = 0;
  let told: Behind = "no";
  let unseen = false;
  /** While someone reads further up: the row at the top of the view, and where it was. */
  let held: { row: Element; top: number } | null = null;

  const end = () => view.scrollHeight - view.clientHeight;
  const topOf = (row: Element) =>
    row.getBoundingClientRect().top - view.getBoundingClientRect().top;

  function goal(): number {
    const now = { at: view.scrollTop, end: end(), height: view.clientHeight };
    if (!cap?.isConnected) return standAt(now, null);
    // What it opened at is read from its first line, however long it is.
    const tall = cap === first ? 0 : cap.offsetHeight;
    return standAt(now, { top: now.at + topOf(cap), height: tall });
  }

  function look(): void {
    const left = end() - view.scrollTop;
    if (left <= NEAR) unseen = false;
    const away = left > FAR && (!following || goal() - view.scrollTop < 1);
    const now: Behind = !away ? "no" : unseen ? "new" : "more";
    if (now !== told) tell(now);
    told = now;
  }

  function put(top: number): void {
    view.scrollTop = top;
    at = view.scrollTop;
  }

  function hold(): void {
    held = null;
    if (following) return;
    // Rows stand in order, so the one at the top is found by halves.
    const rows = body.children;
    let [low, high] = [0, rows.length - 1];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (
        (rows[middle] as Element).getBoundingClientRect().bottom > view.getBoundingClientRect().top
      )
        high = middle;
      else low = middle + 1;
    }
    const row = rows[low];
    if (row) held = { row, top: topOf(row) };
  }

  function stop(): void {
    cancelAnimationFrame(frame);
    frame = 0;
  }

  function glide(): void {
    const instant =
      still() ||
      performance.now() - began < SETTLE_MS ||
      !view.checkVisibility({ visibilityProperty: true });
    if (instant) {
      stop();
      put(goal());
      look();
      return;
    }
    if (frame) return;
    let last = performance.now();
    let place = view.scrollTop;
    // From far away only the last stretch is travelled.
    if (goal() - place > view.clientHeight) place = goal() - view.clientHeight;
    const step = (now: number) => {
      const left = goal() - place;
      if (left < 0.5) {
        frame = 0;
        look();
        return;
      }
      place += Math.max(left * (1 - Math.exp((last - now) / GLIDE_MS)), Math.min(left, 0.5));
      last = now;
      put(place);
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }

  function letGo(): void {
    if (!following) return;
    following = false;
    stop();
    hold();
    look();
  }

  const onScroll = () => {
    const now = view.scrollTop;
    if (frame && Math.abs(now - at) < 2) return;
    if (now < at - 1 && end() - now > NEAR) letGo();
    else if (now >= at && end() - now <= NEAR && !following) {
      following = true;
      cap = null;
    }
    at = now;
    hold();
    look();
  };
  const onWheel = (e: WheelEvent) => e.deltaY < 0 && end() > 0 && letGo();
  const onKey = (e: KeyboardEvent) => UP_KEYS.has(e.key) && letGo();
  // A finger on the page has hold of it.
  const onTouch = () => stop();
  // What they opened grows where it is, instead of being carried off.
  const onClick = (e: MouseEvent) =>
    (e.target as Element).closest?.("[aria-expanded], summary") && letGo();

  const grown = new ResizeObserver(() => {
    if (view.clientHeight !== height) {
      // The last line stays over the field while that grows, or a keyboard comes up.
      put(view.scrollTop + height - view.clientHeight);
      height = view.clientHeight;
      if (following && !frame) put(goal());
    } else if (following) {
      glide();
    } else if (held?.row.isConnected) {
      const moved = topOf(held.row) - held.top;
      if (Math.abs(moved) > 0.5) put(view.scrollTop + moved);
    }
    hold();
    look();
  });
  grown.observe(view);
  grown.observe(body);
  view.addEventListener("scroll", onScroll, { passive: true });
  view.addEventListener("wheel", onWheel, { passive: true });
  view.addEventListener("touchmove", onTouch, { passive: true });
  view.addEventListener("keydown", onKey);
  body.addEventListener("click", onClick);

  return {
    arrived: (row, { sentHere, written }) => {
      if (sentHere) {
        following = true;
        cap = row;
        unseen = false;
      } else if (!following || told !== "no") {
        // Reading something else: they are told, not moved.
        unseen ||= !(following && written);
        look();
        return;
      } else if (!cap?.isConnected || topOf(cap) < 0) {
        cap = row;
      }
      glide();
    },
    toEnd: () => {
      following = true;
      cap = null;
      glide();
      look();
    },
    openAtEnd: () => {
      following = true;
      cap = null;
      stop();
      put(goal());
      look();
    },
    close: () => {
      stop();
      grown.disconnect();
      view.removeEventListener("scroll", onScroll);
      view.removeEventListener("wheel", onWheel);
      view.removeEventListener("touchmove", onTouch);
      view.removeEventListener("keydown", onKey);
      body.removeEventListener("click", onClick);
    },
  };
}

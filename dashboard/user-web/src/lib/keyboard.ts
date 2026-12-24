import { drawFor } from "./gl/motion";

/**
 * A phone's keyboard comes up over the page. What it would cover rides up with
 * it, the same distance on the same curve, and nothing else moves. Left to
 * itself a phone slides the whole page instead, and says how tall the keyboard
 * is only once that is on its way. So a press on a field is taken here, and all
 * of it sets off at once for the height the keyboard had last time.
 */

/** Something the keyboard would cover (riders.ts). */
export type Rider = {
  el: HTMLElement;
  /** How far up its contents go when the room under them changes by this much. */
  moves: (by: number) => number;
  /** Put it where it stands over a keyboard this tall. */
  lay: (height: number) => void;
};

/** Measured on an iPhone, from a recording of its screen. */
const UP = { duration: 340, easing: "cubic-bezier(0.25, 0.9, 0.4, 1)" };
const DOWN = { duration: 320, easing: "cubic-bezier(0.32, 0.72, 0, 1)" };
/** By then the phone has said how tall it really is. */
const SETTLED_MS = 700;
/** Less is the bar a phone shows when there is a real keyboard. */
const LEAST = 120;
const PRESS = { ms: 400, px: 10 };
const KEPT = "keyboard-height";
const FIELDS = "textarea, input:not([type=checkbox], [type=radio], [type=file])";

const riders = new Map<Rider, { laid: number; ride?: Animation }>();
/** How tall the keyboard is, or will be when it is there. */
let height = 0;
/** Until then what the phone says may be about where the keyboard was. */
let expectedUntil = 0;
let check: ReturnType<typeof setTimeout>;

const root = () => document.documentElement;
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const lifted = (by: number) => `translate3d(0, ${-by}px, 0)`;
const liftOf = (el: HTMLElement) => -new DOMMatrix(getComputedStyle(el).transform).m42;

/** Goes with the keyboard from now on, until the returned function is called. */
export function ride(rider: Rider): () => void {
  riders.set(rider, { laid: height });
  rider.lay(height);
  return () => void riders.delete(rider);
}

function send(rider: Rider): Promise<unknown> | null {
  const { el, moves, lay } = rider;
  const now = riders.get(rider)!;
  let from = liftOf(el);
  let to = 0;
  now.ride?.cancel();
  // Down: laid out for all the room at once, and held where it was, so what
  // comes into view is there already. Up: laid out when it has arrived.
  if (height > now.laid) to = moves(height - now.laid);
  else if (height < now.laid) {
    from -= moves(height - now.laid);
    lay(height);
    now.laid = height;
  }
  const arrive = () => {
    if (now.laid !== height) lay(height);
    now.laid = height;
    now.ride = undefined;
  };
  if (still() || !el.checkVisibility({ visibilityProperty: true })) {
    arrive();
    return null;
  }
  const up = height > 0;
  now.ride = el.animate([{ transform: lifted(from) }, { transform: lifted(to) }], {
    ...(up ? UP : DOWN),
    fill: "forwards",
  });
  const mine = now.ride;
  return mine.finished.then(
    () => {
      arrive();
      mine.cancel();
    },
    () => {},
  );
}

function standOver(next: number): void {
  if (next === height) return;
  height = next;
  root().dataset.keyboard = "moving";
  const rides = [...riders.keys()].map(send);
  drawFor(UP.duration + 50);
  void Promise.all(rides).then(() => {
    if (height !== next) return;
    if (next > 0) root().dataset.keyboard = "up";
    else delete root().dataset.keyboard;
  });
}

const isField = (el: Element | null): el is HTMLInputElement | HTMLTextAreaElement =>
  el?.matches(FIELDS) === true;
/** It is written in over the page, and not in a sheet that has room of its own. */
const isOurs = (el: Element | null) =>
  isField(el) && [...riders.keys()].some((r) => r.el.contains(el));

/** With two fingers. By how much of the page is in view: a reader's own size is not a zoom. */
const zoomedIn = (view: VisualViewport) => view.width < root().clientWidth * 0.98;

/** How much of the window it covers. What a zoom leaves out is not a keyboard. */
const covered = (view: VisualViewport) =>
  zoomedIn(view) ? 0 : Math.max(0, Math.round(innerHeight - view.height));

const kept = {
  // One for each way the phone is held.
  key: () => `${KEPT}/${innerWidth}`,
  get: (): number => {
    try {
      return Number(localStorage.getItem(kept.key())) || 0;
    } catch {
      return 0;
    }
  },
  set: (px: number) => {
    try {
      localStorage.setItem(kept.key(), String(px));
    } catch {}
  },
};

function expect(view: VisualViewport, next: number): void {
  expectedUntil = performance.now() + SETTLED_MS;
  standOver(next);
  clearTimeout(check);
  check = setTimeout(() => {
    const real = isOurs(document.activeElement) ? covered(view) : 0;
    // It never came: there is a real one, so the next is not counted on.
    if (next > 0 && real < LEAST) kept.set(0);
    standOver(real);
  }, SETTLED_MS);
}

export function followKeyboard(): void {
  const view = window.visualViewport;
  if (!view) return;
  const { style } = root();
  const fit = () => {
    const now = covered(view);
    style.setProperty("--covered", `${now}px`);
    style.setProperty("--slid", `${now > 0 ? Math.round(view.offsetTop) : 0}px`);
    if (!zoomedIn(view) && (scrollY > 0 || (now === 0 && view.offsetTop > 0))) scrollTo(0, 0);
    if (!isOurs(document.activeElement)) return;
    if (now >= LEAST) kept.set(now);
    if (performance.now() < expectedUntil && now >= LEAST !== height > 0) return;
    standOver(now);
  };
  view.addEventListener("resize", fit);
  view.addEventListener("scroll", fit);

  if (!matchMedia("(pointer: coarse)").matches) return;
  document.addEventListener("focusin", (e) => {
    if (!isOurs(e.target as Element)) return;
    const last = kept.get();
    if (last > 0 && navigator.userActivation?.isActive !== false) expect(view, last);
    // Nothing to go by: whatever the phone says next is about this one.
    else expectedUntil = 0;
  });
  document.addEventListener("focusout", (e) => {
    // Still the one being written in: only the window was left.
    if (document.activeElement === e.target || isOurs(e.relatedTarget as Element | null)) return;
    if (isOurs(e.target as Element)) expect(view, 0);
  });
  focusWithoutSliding();
}

/** Pressed by a finger, a field is given the page's own focus: that one does not slide the page. */
function focusWithoutSliding(): void {
  let press: { x: number; y: number; at: number } | null = null;
  document.addEventListener(
    "touchstart",
    ({ touches }) => {
      const [t] = touches;
      press = t && touches.length === 1 ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
    },
    { passive: true },
  );
  document.addEventListener(
    "touchend",
    (e) => {
      const target = e.target as Element;
      const field = target.closest("label")?.control ?? target;
      const [t] = e.changedTouches;
      if (!press || !t || !isField(field) || field === document.activeElement) return;
      const moved = Math.hypot(t.clientX - press.x, t.clientY - press.y);
      if (moved > PRESS.px || Date.now() - press.at > PRESS.ms) return;
      e.preventDefault();
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    },
    { passive: false },
  );
}

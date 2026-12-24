/**
 * One clock and one light for everything drawn on the page, so that glass and
 * the cloth behind it always agree. It runs only while something moves: at
 * rest nothing is drawn at all, which is what a laptop's battery wants.
 */

export type Moment = {
  /** Seconds. It does not begin at zero: every visit opens on a different fold. */
  time: number;
  /** Milliseconds since the last frame. */
  took: number;
  /** Where the light leans: the pointer, followed slowly, from the middle of the screen. */
  pointer: { x: number; y: number };
  /** The part of the dots this machine can keep up with, up to 1. */
  detail: number;
};
/** Returns true while it still has somewhere to move to. */
type Painter = (now: Moment) => boolean | undefined;

/** With each, whether it goes where the page goes. The cloth does not: it lies behind. */
const painters = new Map<Painter, boolean>();
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const lean = { x: 0.2, y: 0.25 };
const moment: Moment = {
  time: Math.random() * 400,
  took: 0,
  pointer: { x: 0.2, y: 0.25 },
  detail: 1,
};
/** A machine that cannot keep up gets fewer dots, not a stutter. */
const SLOW_FRAME_MS = 26;
const LEAST_DETAIL = 0.35;
let slow = 0;
let frame = 0;
let last = 0;
/** Something on the page is being moved until then. */
let carriedUntil = 0;
let onlyCarried = false;
/** How fast time goes for the cloth: 1 while it moves, 0 at rest. */
const pace = { to: 1, at: 1 };
const SETTLE_MS = 1_400;

function tick(now: number): void {
  moment.took = Math.min(now - last, 100);
  last = now;
  slow = moment.took > SLOW_FRAME_MS ? slow + 1 : Math.max(0, slow - 1);
  if (slow > 20) {
    moment.detail = Math.max(LEAST_DETAIL, moment.detail * 0.7);
    slow = 0;
  }
  let moving = false;
  if (!still()) {
    pace.at += (pace.to - pace.at) * (1 - Math.exp((-3 * moment.took) / SETTLE_MS));
    if (Math.abs(pace.to - pace.at) < 0.004) pace.at = pace.to;
    moment.time += (moment.took / 1000) * pace.at;
    const [x, y] = [lean.x - moment.pointer.x, lean.y - moment.pointer.y];
    moment.pointer.x += x * 0.04 * pace.at;
    moment.pointer.y += y * 0.04 * pace.at;
    moving = pace.at > 0;
  }
  // Nothing but the page moves: what lies still behind it is not drawn again.
  const all = moving || !onlyCarried;
  onlyCarried = now < carriedUntil;
  for (const [paint, carried] of painters) {
    if (all || carried) moving = paint(moment) === true || moving;
  }
  frame = (moving || onlyCarried) && !still() ? requestAnimationFrame(tick) : 0;
}

/** Let the cloth move, or let it come to rest. */
export function setPace(moving: boolean): void {
  pace.to = moving ? 1 : 0;
  redraw();
}

const follow = (e: PointerEvent) => {
  const shorter = Math.min(innerWidth, innerHeight);
  lean.x = (e.clientX - innerWidth / 2) / shorter;
  lean.y = (innerHeight / 2 - e.clientY) / shorter;
};

let held = false;
/** Everything stops where it is, at once, until it is let go: a phone has no frames to spare. */
export function hold(on: boolean): void {
  held = on;
  if (on) {
    cancelAnimationFrame(frame);
    frame = 0;
  } else redraw();
}

/** Draw the next frame, whatever is moving. */
export function redraw(): void {
  onlyCarried = false;
  begin();
}

/** What stands on the page is being carried somewhere for this long. */
export function drawFor(ms: number): void {
  carriedUntil = performance.now() + ms;
  if (!frame) onlyCarried = true;
  begin();
}

function begin(): void {
  if (frame || held || painters.size === 0) return;
  // The clock stood still: the time since its last frame is not time that passed.
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

/** Paint whenever something moves, until the returned function is called. */
export function animate(paint: Painter, carried = false): () => void {
  if (painters.size === 0) addEventListener("pointermove", follow, { passive: true });
  painters.set(paint, carried);
  redraw();
  return () => {
    painters.delete(paint);
    if (painters.size > 0) return;
    cancelAnimationFrame(frame);
    frame = 0;
    removeEventListener("pointermove", follow);
  };
}

/** Moves to where it is sent like something with weight. */
export function spring(at: number, stiffness = 170, damping = 16) {
  let speed = 0;
  return {
    to: at,
    at,
    push(by: number) {
      speed += by;
    },
    step(ms: number): number {
      if (still()) this.at = this.to;
      // Short steps, or a slow frame would throw it.
      for (let left = Math.min(ms, 64) / 1000; left > 0; left -= 0.008) {
        const dt = Math.min(left, 0.008);
        speed += ((this.to - this.at) * stiffness - speed * damping) * dt;
        this.at += speed * dt;
      }
      return this.at;
    },
    /** It has not arrived yet. */
    get moving(): boolean {
      return Math.abs(this.to - this.at) > 0.001 || Math.abs(speed) > 0.001;
    },
  };
}

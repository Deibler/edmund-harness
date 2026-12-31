import { ranFor } from "./clock.ts";

/**
 * How much work something is, in milliseconds of processor time. The clock on
 * the wall also counts whatever else the machine was doing, and that is what a
 * CI runner fails on. The least of three, so that a collection or a cold start
 * in one of them says nothing.
 */
export function workMs(work: () => void): number {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const before = ranFor();
    work();
    least = Math.min(least, (ranFor() - before) / 1_000);
  }
  return least;
}

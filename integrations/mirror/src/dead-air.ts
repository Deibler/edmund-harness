/**
 * Nothing audible yet: decide when to give a sign that the mirror is on it.
 *
 * At most one line per request. It waits while the answer is visibly being
 * written, and does not wait at all once a slow tool starts.
 */

import { ACK_AFTER_MS } from "./acknowledge.ts";

export class DeadAir {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private waiting = false;
  private due = false;

  constructor(
    private readonly deps: {
      /** True while something else is already being said or about to be. */
      busy: () => boolean;
      /** True while the answer itself is being written. */
      writing: () => boolean;
      fill: () => void;
    },
    private readonly afterMs: number = ACK_AFTER_MS,
  ) {}

  arm(): void {
    this.cancel();
    this.waiting = true;
    this.schedule();
  }

  /** A tool began. Slow ones are announced now; others only once time is up. */
  tool(slow: boolean): void {
    if (this.due || slow) this.attempt(true);
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.waiting = false;
    this.due = false;
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.due = true;
      this.attempt(false);
    }, this.afterMs);
    this.timer.unref?.();
  }

  private attempt(usingTool: boolean): void {
    if (!this.waiting || this.deps.busy()) return;
    if (!usingTool && this.deps.writing()) {
      if (!this.timer) this.schedule();
      return;
    }
    this.cancel();
    this.deps.fill();
  }
}

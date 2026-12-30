/**
 * Recordings from the screen, acted on one at a time in the order they came.
 *
 * Only the front is ever looked at, once it has been transcribed, has failed or
 * has had its own time. `clear` starts again from nothing, for a screen that
 * went away or came back.
 */

/** Event ids remembered, so one the screen sends again does not run twice. */
const REMEMBERED = 64;

type Recording = {
  /** Undefined while it is being transcribed; null when it could not be. */
  heard?: string | null;
  run: (heard: string | null) => Promise<void> | void;
  drop: () => void;
  done: () => void;
  timer: ReturnType<typeof setTimeout>;
};

export class RecordingQueue {
  private waiting: Recording[] = [];
  private readonly taken: string[] = [];
  private generation = 0;
  /** The generation being worked through, if any. */
  private working: number | null = null;

  /** `deadlineMs`: how long each has to be transcribed, from when it arrives. */
  constructor(private readonly deadlineMs: number) {}

  /** False for an event already taken. */
  admit(eventId: string): boolean {
    if (this.taken.includes(eventId)) return false;
    this.taken.push(eventId);
    if (this.taken.length > REMEMBERED) this.taken.shift();
    return true;
  }

  /** Resolves once this one has been acted on or dropped. */
  add(
    transcript: Promise<string | null>,
    run: Recording["run"],
    drop: Recording["drop"],
  ): Promise<void> {
    return new Promise((done) => {
      const settle = (heard: string | null) => {
        if (item.heard !== undefined) return;
        clearTimeout(item.timer);
        item.heard = heard;
        void this.work();
      };
      const item: Recording = {
        run,
        drop,
        done,
        timer: setTimeout(() => settle(null), this.deadlineMs),
      };
      item.timer.unref?.();
      this.waiting.push(item);
      void transcript.then(settle);
    });
  }

  clear(): void {
    this.generation += 1;
    for (const item of this.waiting.splice(0)) {
      clearTimeout(item.timer);
      item.drop();
      item.done();
    }
  }

  private async work(): Promise<void> {
    const generation = this.generation;
    if (this.working === generation) return;
    this.working = generation;
    while (generation === this.generation && this.waiting[0]?.heard !== undefined) {
      const item = this.waiting.shift()!;
      try {
        await item.run(item.heard!);
      } catch (err) {
        console.error(`[mirror] a recording could not be acted on: ${String(err).slice(0, 240)}`);
      } finally {
        item.done();
      }
    }
    if (this.working === generation) this.working = null;
  }
}

/**
 * The one short line the mirror says when a reply is slow to start.
 *
 * Written here, not by the model, and synthesized ahead of need so it plays
 * the moment it is wanted.
 */

/** How long after the request is understood before silence is worth filling. */
export const ACK_AFTER_MS = 1_200;

const WAITING = ["One second.", "Just a moment.", "Give me a moment."];
const LOOKING = ["Let me look.", "Let me check.", "Looking now."];

/** Tool notes (see activityDetailForTool) that are slow enough to announce at once. */
const SLOW_TOOL = /searching|reading|making|browsing|delegating|running/i;

export function slowTool(detail: string | undefined): boolean {
  return detail !== undefined && SLOW_TOOL.test(detail);
}

export class Acknowledgements<Audio> {
  private readonly prepared = new Map<string, Promise<Audio | null>>();
  private turn = 0;
  private preparing = false;

  constructor(
    private readonly synthesize: (text: string) => Promise<Audio>,
    /** Changes when the voice does, so a line is never kept in the old one. */
    private readonly voiceKey: () => string = () => "",
  ) {}

  /**
   * Make the lines while nothing else wants the speech engine. It does one
   * thing at a time, transcription included, so they go one by one and stop
   * when a request arrives. Safe to call again; a failed one is retried.
   */
  async prepare(idle: () => boolean): Promise<void> {
    if (this.preparing) return;
    this.preparing = true;
    try {
      for (const line of [...WAITING, ...LOOKING]) {
        if (!idle()) return;
        await this.audio(line);
      }
    } finally {
      this.preparing = false;
    }
  }

  /** The next line, never the same as the one before it. */
  next(usingTool: boolean): { text: string; audio: Promise<Audio | null> } {
    const lines = usingTool ? LOOKING : WAITING;
    const text = lines[this.turn++ % lines.length]!;
    return { text, audio: this.audio(text) };
  }

  private audio(text: string): Promise<Audio | null> {
    const key = `${this.voiceKey()}|${text}`;
    let ready = this.prepared.get(key);
    if (!ready) {
      ready = Promise.resolve()
        .then(() => this.synthesize(text))
        .catch(() => {
          this.prepared.delete(key);
          return null;
        });
      this.prepared.set(key, ready);
    }
    return ready;
  }
}

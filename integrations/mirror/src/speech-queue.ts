/**
 * Sentences waiting to be said, sent one at a time and in order.
 *
 * The screen holds a short audio queue, so only a few utterances are handed
 * over at once; what piles up behind them is joined into longer ones.
 */

/** "hold" keeps the sentence for later; "drop" abandons everything waiting. */
export type SendGate = "go" | "hold" | "drop";

const MERGE_UP_TO_CHARS = 280;

export class SpeechQueue {
  private waiting: string[] = [];
  private running = false;
  private pumping: Promise<void> = Promise.resolve();
  /** Bumped by clear(), so a send that was in progress cannot put text back. */
  private generation = 0;

  constructor(
    private readonly deps: {
      gate: () => SendGate;
      /** True while something is already playing, so joining costs no time. */
      playing: () => boolean;
      /** Resolves "hold" when the moment passed and the text should be kept. */
      send: (text: string) => Promise<"done" | "hold">;
      drained: () => void;
    },
  ) {}

  push(text: string): void {
    this.waiting.push(text);
    this.poke();
  }

  /** Try again: something that was holding the queue may have changed. */
  poke(): void {
    if (!this.running && this.waiting.length > 0) this.pumping = this.pump();
  }

  /** Resolves once all that can be sent now has been. */
  settled(): Promise<void> {
    return this.pumping;
  }

  /** Drop everything not yet sent, and say what was dropped. */
  clear(): string[] {
    this.generation += 1;
    return this.waiting.splice(0);
  }

  get busy(): boolean {
    return this.running || this.waiting.length > 0;
  }

  get empty(): boolean {
    return this.waiting.length === 0;
  }

  private async pump(): Promise<void> {
    if (this.running || this.waiting.length === 0) return;
    this.running = true;
    let sent = false;
    let held = false;
    try {
      while (this.waiting.length > 0) {
        const gate = this.deps.gate();
        if (gate === "hold") break;
        if (gate === "drop") {
          this.clear();
          break;
        }
        const generation = this.generation;
        let text = this.waiting.shift()!;
        while (
          this.deps.playing() &&
          this.waiting[0] !== undefined &&
          text.length + this.waiting[0].length < MERGE_UP_TO_CHARS
        ) {
          text = `${text} ${this.waiting.shift()}`;
        }
        if ((await this.deps.send(text)) === "hold") {
          if (generation === this.generation) this.waiting.unshift(text);
          held = true;
          break;
        }
        sent = true;
      }
    } finally {
      this.running = false;
    }
    if (sent && !held && this.waiting.length === 0) this.deps.drained();
  }
}

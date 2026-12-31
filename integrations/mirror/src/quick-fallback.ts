/**
 * The quick voice with a second model behind it: the first choice answers, and
 * when it fails or has said nothing for a few seconds the other one does, once.
 * Once a word has been said or a tool has started, the reply is the first
 * model's to finish, so nothing is said or done twice.
 */
import type { QuickModel, QuickText } from "./quick-model.ts";

/** A model that can say when a stopped reply has really ended. */
type Model = QuickModel & { idle?(): Promise<void> };

const SILENT_FOR_MS = 4_000;

export class FallbackQuickModel implements QuickModel {
  private stops = 0;
  private busy = false;
  /** The last exchange, for whichever model did not hear it. */
  private last: { model: Model; asked: string; said: string } | null = null;
  /** How many replies the second model gave. */
  fallbacks = 0;

  constructor(
    private readonly first: Model,
    private readonly second: Model,
    private readonly patienceMs = SILENT_FOR_MS,
  ) {}

  async ask(message: string, onText: QuickText, onTool = () => {}): Promise<string> {
    if (this.busy) throw new Error("the quick model is busy");
    this.busy = true;
    const stops = this.stops;
    let started = false;
    let gaveUp = false;
    const timer = setTimeout(() => {
      if (started) return;
      gaveUp = true;
      this.first.stop();
    }, this.patienceMs);
    try {
      try {
        const said = await this.first.ask(
          this.withEarlier(this.first, message),
          (delta, complete) => {
            if (gaveUp) return;
            started = true;
            onText(delta, complete);
          },
          () => {
            if (gaveUp) return;
            started = true;
            onTool();
          },
        );
        this.last = { model: this.first, asked: theirWords(message), said };
        return said;
      } catch (error) {
        if (stops !== this.stops || started) throw error;
        const why = gaveUp ? "silent too long" : (error as Error).message.slice(0, 160);
        console.warn(`[mirror] quick: asking the backup (${why})`);
      }
      // A tool call still in flight must not land in the backup's reply.
      await this.first.idle?.();
      if (stops !== this.stops) throw new Error("stopped");
      this.fallbacks += 1;
      const said = await this.second.ask(this.withEarlier(this.second, message), onText, onTool);
      this.last = { model: this.second, asked: theirWords(message), said };
      return said;
    } finally {
      clearTimeout(timer);
      this.busy = false;
    }
  }

  stop(): void {
    this.stops += 1;
    this.first.stop();
    this.second.stop();
  }

  reset(): void {
    this.last = null;
    this.first.reset();
    this.second.reset();
  }

  close(): void {
    this.stops += 1;
    this.first.close();
    this.second.close();
  }

  private withEarlier(model: Model, message: string): string {
    const last = this.last;
    if (!last || last.model === model) return message;
    return `[Just before this]\nThey said: ${last.asked}\nYou said: ${last.said}\n\n${message}`;
  }
}

function theirWords(message: string): string {
  const at = message.lastIndexOf("[They said]\n");
  return (at < 0 ? message : message.slice(at + 12)).slice(0, 300);
}

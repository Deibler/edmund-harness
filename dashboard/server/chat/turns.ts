/** Waiting per conversation: more than the pictures one screen of files asks for at once. */
const LINE = 60;
const FAILED_FOR_MS = 60 * 60_000;
const FAILURES_KEPT = 1_000;

/**
 * Slow work on files that people sent: pictures made lighter, spreadsheets read.
 *
 * A file can be made to take all the time it is allowed. So a conversation has
 * one piece of work going at a time and the conversations go in turn: whoever
 * sends such a file holds up only themselves. Their line has an end, and what
 * failed is not tried again for an hour.
 */
export class Turns {
  private readonly lines = new Map<string, Array<() => void>>();
  private readonly busy = new Set<string>();
  private readonly doing = new Map<string, Promise<unknown>>();
  private readonly failed = new Map<string, number>();

  constructor(private readonly atOnce: number) {}

  /** What `work` made. Null when it made nothing, did so before, or the line is full. */
  async run<T>(
    conversation: string,
    job: string,
    work: () => Promise<T | null>,
  ): Promise<T | null> {
    if (Date.now() < (this.failed.get(job) ?? 0)) return null;
    const same = this.doing.get(job) as Promise<T | null> | undefined;
    if (same) return same;
    const made = this.inTurn(conversation, job, work).finally(() => this.doing.delete(job));
    this.doing.set(job, made);
    return made;
  }

  private async inTurn<T>(
    conversation: string,
    job: string,
    work: () => Promise<T | null>,
  ): Promise<T | null> {
    if ((this.lines.get(conversation)?.length ?? 0) >= LINE) return null;
    await new Promise<void>((go) => {
      this.lines.set(conversation, [...(this.lines.get(conversation) ?? []), go]);
      this.next();
    });
    try {
      const made = await work();
      if (made === null) this.remember(job);
      return made;
    } finally {
      this.busy.delete(conversation);
      this.next();
    }
  }

  private next(): void {
    for (const [conversation, [go, ...rest]] of this.lines) {
      if (this.busy.size >= this.atOnce) return;
      if (this.busy.has(conversation) || !go) continue;
      // Taken out and put back at the end: the others go before their next one.
      this.lines.delete(conversation);
      if (rest.length > 0) this.lines.set(conversation, rest);
      this.busy.add(conversation);
      go();
    }
  }

  private remember(job: string): void {
    this.failed.set(job, Date.now() + FAILED_FOR_MS);
    const [oldest] = this.failed.keys();
    if (oldest !== undefined && this.failed.size > FAILURES_KEPT) this.failed.delete(oldest);
  }
}

/**
 * When a part recall needs has stopped working, rather than failed once: this
 * many failures in a row, spanning at least this long. Told once per outage
 * and once when it ends.
 *
 * Recall treats its own failures as "nothing found" so a reply is never held
 * up. Until 2026-11-25 that was also the only trace: 364 turns were answered
 * without recall across four outages with no alert.
 */
export type OutageAfter = { failures: number; ms: number };
const OUTAGE_AFTER: OutageAfter = { failures: 3, ms: 5 * 60_000 };

export type OutageEvent = {
  kind: "failing" | "recovered";
  /** The part that failed: an embedding model, or the recall process. */
  part: string;
  /** The latest error. Empty on a recovery. */
  error: string;
  failures: number;
  failingForMs: number;
};

export class OutageWatch {
  private failures = 0;
  private sinceMs = 0;
  private lastError = "";
  private told = false;

  constructor(
    private readonly part: string,
    private readonly tell: (event: OutageEvent) => void,
    private readonly after: OutageAfter = OUTAGE_AFTER,
  ) {}

  /** Zero failures means healthy. */
  health(): { failures: number; failingSinceMs: number | null; lastError: string | null } {
    const failing = this.failures > 0;
    return {
      failures: this.failures,
      failingSinceMs: failing ? this.sinceMs : null,
      lastError: failing ? this.lastError : null,
    };
  }

  worked(): void {
    if (this.failures === 0) return;
    const event = this.event("recovered", "");
    const told = this.told;
    this.failures = 0;
    this.sinceMs = 0;
    this.lastError = "";
    this.told = false;
    if (told) this.report(event);
  }

  failed(error: string): void {
    if (this.failures === 0) this.sinceMs = Date.now();
    this.failures++;
    this.lastError = error;
    if (this.told) return;
    if (this.failures < this.after.failures || Date.now() - this.sinceMs < this.after.ms) return;
    this.told = true;
    this.report(this.event("failing", error));
  }

  private event(kind: OutageEvent["kind"], error: string): OutageEvent {
    const failingForMs = Date.now() - this.sinceMs;
    return { kind, part: this.part, error, failures: this.failures, failingForMs };
  }

  private report(event: OutageEvent): void {
    try {
      this.tell(event);
    } catch {
      // Reporting must never be what breaks recall.
    }
  }
}

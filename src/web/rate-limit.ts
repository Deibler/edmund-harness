/**
 * Sliding-window, in-memory rate limiter for token-gated public routes.
 *
 * Caps how often a given remote IP can hit the endpoint, so an attacker
 * can't spray guesses at /a/<id>/<key>. Memory-only is fine here:
 *   - The dashboard is a single process (no fan-out).
 *   - State loss on restart is acceptable — it just resets counters.
 *
 * Not meant to be a general-purpose limiter; keep the surface small.
 */

export type LimiterOptions = {
  /** How many hits allowed per window. */
  max: number;
  /** Window size in ms. */
  windowMs: number;
  /** Upper bound on distinct keys kept in memory (prevents DOS via ip churn). */
  maxKeys?: number;
  now?: () => number;
};

export class RateLimiter {
  /** In the order each was last allowed, so the first is the one quiet longest. */
  private hits = new Map<string, number[]>();
  /** What the keys there is no room to count on their own have had between them. */
  private readonly rest: number[] = [];
  private readonly max: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: LimiterOptions) {
    this.max = opts.max;
    this.windowMs = opts.windowMs;
    this.maxKeys = opts.maxKeys ?? 50_000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Record a hit for `key` and return whether the caller is still under the
   * limit. The check and record happen atomically — never call this twice
   * "to check then record", that would double-count.
   */
  allow(key: string): boolean {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const arr = this.hits.get(key) ?? this.begin(cutoff);
    // Drop timestamps that fell out of the window. Amortized O(1) because
    // each timestamp is pushed once and dropped once.
    let i = 0;
    while (i < arr.length && arr[i]! < cutoff) i++;
    if (i > 0) arr.splice(0, i);
    if (arr.length >= this.max) return false;
    arr.push(now);
    if (arr !== this.rest) {
      this.hits.delete(key);
      this.hits.set(key, arr);
    }
    return true;
  }

  /** Whether `key` has used its limit up. Asks only: nothing is recorded. */
  isFull(key: string): boolean {
    const cutoff = this.now() - this.windowMs;
    const arr = this.hits.get(key) ?? (this.isCrowded(cutoff) ? this.rest : []);
    return (arr[arr.length - this.max] ?? Number.NEGATIVE_INFINITY) >= cutoff;
  }

  /**
   * Room for a key not seen before. Only one with nothing left in the window
   * is forgotten: dropping a live one would give it its whole allowance again,
   * which made asking from enough addresses a way round the limit. While every
   * key is live, newcomers share one allowance.
   */
  private begin(cutoff: number): number[] {
    if (this.isCrowded(cutoff)) return this.rest;
    if (this.hits.size >= this.maxKeys) this.hits.delete(this.hits.keys().next().value!);
    return [];
  }

  /** Whether every place is taken by a key still in its window. */
  private isCrowded(cutoff: number): boolean {
    if (this.hits.size < this.maxKeys) return false;
    const [oldest] = this.hits.values();
    return oldest!.at(-1)! >= cutoff;
  }
}

import type { SessionKey } from "../sessions/key.ts";
import { log } from "../util/log.ts";
import { type MaintenanceDeps, runMaintenance } from "./maintainer.ts";

/**
 * Schedules `runMaintenance` calls after the main model replies. Mirrors
 * the shape of `GhostObserver.onMainReplied`:
 *
 *   - Dedup'd timer per session (60-120s deferred), so a rapid follow-up
 *     reply resets rather than schedules a second run.
 *   - Per-session min-interval (config.people_maintainer.min_interval_minutes)
 *     hard floor — prevents bursty back-and-forth from spending Haiku tokens
 *     every few seconds.
 *   - Runs regardless of brown-nose state (deliberately decoupled from the
 *     ghost; turning proactive outreach off doesn't mute memory hygiene).
 *
 * Failures are caught and logged — maintenance is enrichment, never on the
 * critical reply path.
 */
export class PersonMaintainer {
  private pending = new Map<SessionKey, ReturnType<typeof setTimeout>>();
  private lastRunAtMs = new Map<SessionKey, number>();
  private stopped = false;

  private running = new Set<SessionKey>();
  private requested = new Set<SessionKey>();

  constructor(
    private readonly deps: MaintenanceDeps,
    private readonly run = runMaintenance,
    private readonly clock = {
      now: () => Date.now(),
      defer: (fn: () => void, ms: number) => setTimeout(fn, ms),
    },
  ) {}

  // Generated speech isn't in chat.db. Retain just a bounded window in
  // memory, keyed by message GUID, until the deferred reader gets to it.
  private voice = new Map<string, string>();
  rememberVoice(guid: string, text: string): void {
    if (!guid || !this.deps.config.people_maintainer.enabled) return;
    this.voice.set(guid, text.slice(0, 8000));
    if (this.voice.size > 256) this.voice.delete(this.voice.keys().next().value!);
  }

  onMainReplied(sessionKey: SessionKey): void {
    if (this.stopped || !this.deps.config.people_maintainer.enabled) return;
    const interval = this.deps.config.people_maintainer.min_interval_minutes * 60_000;
    const remaining =
      (this.lastRunAtMs.get(sessionKey) ?? Number.NEGATIVE_INFINITY) + interval - this.clock.now();
    // A final reply near the end of the cooldown cannot push a pending
    // pass past its deadline. Outside a cooldown debounce as usual.
    this.schedule(
      sessionKey,
      remaining > 0 ? remaining : 60_000 + Math.floor(Math.random() * 60_000),
    );
  }

  private schedule(sessionKey: SessionKey, delayMs: number): void {
    if (this.stopped) return;
    const existing = this.pending.get(sessionKey);
    if (existing) clearTimeout(existing);
    const t = this.clock.defer(() => {
      this.pending.delete(sessionKey);
      void this.runIfDue(sessionKey);
    }, delayMs);
    if (typeof t.unref === "function") t.unref();
    this.pending.set(sessionKey, t);
  }

  async runNow(sessionKey: SessionKey): Promise<void> {
    await this.runIfDue(sessionKey, { bypassMinInterval: true });
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  private async runIfDue(
    sessionKey: SessionKey,
    opts: { bypassMinInterval?: boolean } = {},
  ): Promise<void> {
    if (this.running.has(sessionKey)) {
      this.requested.add(sessionKey);
      return;
    }
    const minIntervalMs = this.deps.config.people_maintainer.min_interval_minutes * 60_000;
    const lastRun = this.lastRunAtMs.get(sessionKey) ?? Number.NEGATIVE_INFINITY;
    const since = this.clock.now() - lastRun;
    if (!opts.bypassMinInterval && since < minIntervalMs) {
      this.schedule(sessionKey, minIntervalMs - since);
      return;
    }
    this.running.add(sessionKey);
    try {
      const result = await this.run(sessionKey, { ...this.deps, voice: this.voice });
      this.lastRunAtMs.set(sessionKey, this.clock.now());
      if (!result.ok) {
        log.debug?.("maintainer", "no-op", { session: sessionKey, reason: result.reason });
      }
    } catch (err) {
      log.warn("maintainer", "run crashed", {
        session: sessionKey,
        err: (err as Error).message,
      });
    } finally {
      this.running.delete(sessionKey);
      if (this.requested.delete(sessionKey)) this.schedule(sessionKey, minIntervalMs);
    }
  }
}

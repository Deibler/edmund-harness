import { type CronStore, fireIdOf } from "../cron/store.ts";
import type { CronJob } from "../cron/types.ts";
import { guarded } from "../util/every.ts";
import { humanMs, log } from "../util/log.ts";

/** What a fire is told about how it comes to be running. */
export type FireContext = {
  /** Its turn had already begun once, and a restart cut it off (scheduler/replay.ts). */
  cutOff: boolean;
  /**
   * Take the session's fires still waiting behind this one that `accept`
   * wants. They are not run on their own, and stay on the store's record of
   * fires in flight until this one ends, so a restart loses none of them.
   * One that a restart had cut off is never offered: what it was in the
   * middle of has to be said to it alone.
   */
  takeWaiting?: (accept: (job: CronJob) => boolean) => CronJob[];
};

type Waiting = { job: CronJob; context: FireContext };

export type SchedulerOptions = {
  store: Pick<CronStore, "nextDue" | "claimFire" | "endFire">;
  onFire: (job: CronJob, context: FireContext) => Promise<void> | void;
  onError?: (err: unknown) => void;
};

/**
 * How long the drain waits before looking again at a job that marking fired
 * did not move. On 2026-11-01 the next-fire arithmetic answered with a past
 * time for an hour (the clocks had gone back), the drain launched one hourly
 * job 7.7 million times, and the daemon answered nobody for 28 minutes. The
 * arithmetic is fixed; this keeps the same shape of mistake to one launch a
 * minute.
 */
const STUCK_RETRY_MS = 60_000;

/**
 * Fire-and-reschedule loop. Keeps one setTimeout armed for the next-due job.
 * When that job fires, we hand it to `onFire`, then rearm for the new next.
 *
 * Deliberately simple: no threading, no cluster. One process owns all jobs.
 * `poke()` lets callers (e.g. the MCP tool handler that just created a job)
 * re-evaluate the timer without waiting for the previous one to expire.
 *
 * Fires for one session run one after another, in due order; different
 * sessions do not wait for each other. They used to: the drain awaited each
 * fire, a whole model turn, so on 2026-09-25 one 38-minute bg-job-done turn
 * in a DM held the mirror's 21:00 severe-weather check until it was 34
 * minutes late and skipped as stale.
 */
export class Scheduler {
  private store: SchedulerOptions["store"];
  private onFire: SchedulerOptions["onFire"];
  private onError: SchedulerOptions["onError"];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private armedForMs: number | null = null;
  private stopped = false;
  /**
   * True while `fireDue` drains. Guards a nasty race: a `poke()` (the 15s
   * heartbeat from main.ts) landing mid-drain would see `armedForMs===null`,
   * pull a still-unmarked job out of `nextDue()`, and fire the SAME job
   * twice — the user sees duplicate replies. The drain marks each job fired
   * before handing it on and never awaits a fire, so it is short now, but
   * the flag still keeps a second drain out.
   */
  private firing = false;
  /** Each session's chain of fires, while any is queued or running. */
  private chains = new Map<string, Promise<void>>();
  /** Fires handed on and not begun, by session, in order. */
  private waiting = new Map<string, Waiting[]>();

  constructor(opts: SchedulerOptions) {
    this.store = opts.store;
    this.onFire = opts.onFire;
    this.onError = opts.onError;
  }

  start(): void {
    this.rearm();
  }

  /**
   * Launch nothing more. A fire still running is left on the store's record
   * of fires in flight, and so is one that ends from here on: it ends because
   * the daemon is stopping, not because its work is done, and the next start
   * launches it again.
   */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Launch again a fire the last daemon left unfinished. */
  relaunch(job: CronJob, context: FireContext): void {
    this.launch(job, context);
  }

  /** Recompute the next wakeup. Call after creating/canceling a job. */
  poke(): void {
    this.rearm();
  }

  private rearm(): void {
    if (this.stopped) return;
    // If a fire is in progress, skip — fireDue rearms itself when it's done.
    // Without this, poke() during a long onFire() double-fires the job.
    if (this.firing) return;
    const next = this.store.nextDue();
    if (!next) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.armedForMs = null;
      log.debug("sched", "idle (no active jobs)");
      return;
    }
    if (this.armedForMs === next.nextFireMs && this.timer) return;
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.max(0, next.nextFireMs - Date.now());
    this.armedForMs = next.nextFireMs;
    this.timer = setTimeout(this.drain, Math.min(delay, 2_147_483_000));
    log.debug("sched", "armed", {
      job: next.id,
      session: next.sessionKey,
      at: new Date(next.nextFireMs).toISOString(),
      in: humanMs(delay),
    });
  }

  /** What every timer here runs. A throw that got out of it would end the process. */
  private readonly drain = guarded("run due jobs", () => this.fireDue());

  private async fireDue(): Promise<void> {
    if (this.firing) return;
    this.firing = true;
    this.timer = null;
    this.armedForMs = null;
    // A job the store hands back in the same drain was not moved by being
    // marked fired. Launching it again would never end: see STUCK_RETRY_MS.
    let stuck: CronJob | null = null;
    /** The one being marked fired, for as long as that takes. */
    let marking: CronJob | null = null;
    const launched = new Set<string>();
    try {
      const now = Date.now();
      // Drain all overdue jobs (in case we woke up late).
      while (!this.stopped) {
        const job = this.store.nextDue();
        if (!job || job.nextFireMs > now) break;
        if (launched.has(job.id)) {
          stuck = job;
          break;
        }
        launched.add(job.id);
        // Mark-before-await: if the daemon crashes mid-onFire (long Claude
        // turn, OOM, etc.) we don't want this recurring job to refire on
        // restart and deliver duplicates. `claimFire` advances next_fire_ms
        // (recurring) or sets status=done (one-shot) — either way, after a
        // crash the job is in a safe terminal/advanced state. In the same
        // step it records the fire as in flight, which is what lets the
        // next start launch it again, a bounded number of times, when the
        // daemon stops before it ends.
        marking = job;
        this.store.claimFire(job, Date.now());
        marking = null;
        this.launch(job, { cutOff: false });
      }
    } catch (err) {
      // It could not be marked fired (the disk is full, say), so it was not
      // launched and is still due. Tried again at once, that would go round
      // as fast as it can fail.
      stuck = marking;
      this.onError?.(err);
    } finally {
      this.firing = false;
      if (stuck && !this.stopped) {
        log.error("sched", "job is still due after being marked fired; trying again in a minute", {
          job: stuck.id,
          session: stuck.sessionKey,
          next_fire: new Date(stuck.nextFireMs).toISOString(),
        });
        // Armed for the job's own time, so the heartbeat's poke() leaves this timer alone.
        this.armedForMs = stuck.nextFireMs;
        this.timer = setTimeout(this.drain, STUCK_RETRY_MS);
      } else {
        this.rearm();
      }
    }
  }

  /** Queue a fire behind its own session's earlier fires, never behind
   *  another session's. */
  private launch(job: CronJob, context: FireContext): void {
    const prev = this.chains.get(job.sessionKey) ?? Promise.resolve();
    const line = this.waiting.get(job.sessionKey) ?? [];
    this.waiting.set(job.sessionKey, line);
    const entry: Waiting = { job, context };
    line.push(entry);
    /** Fires this one took in: they end when it does. */
    const took: CronJob[] = [];
    const takeWaiting = (accept: (job: CronJob) => boolean): CronJob[] => {
      const theirs = line.filter((w) => !w.context.cutOff && accept(w.job));
      for (const w of theirs) line.splice(line.indexOf(w), 1);
      took.push(...theirs.map((w) => w.job));
      return theirs.map((w) => w.job);
    };
    const run = async (): Promise<void> => {
      const at = line.indexOf(entry);
      // Taken in by an earlier fire, which ended it as well.
      if (at < 0) return;
      // Queued behind another fire when the daemon began to stop: not
      // started now, and still on record for the next start.
      if (this.stopped) return;
      line.splice(at, 1);
      try {
        await this.onFire(job, { ...context, takeWaiting });
      } catch (err) {
        this.onError?.(err);
      }
      if (this.stopped) return;
      for (const done of [job, ...took]) {
        try {
          this.store.endFire(fireIdOf(done));
        } catch (err) {
          this.onError?.(err);
        }
      }
    };
    const next = prev.then(run);
    this.chains.set(job.sessionKey, next);
    void next.then(() => {
      if (this.chains.get(job.sessionKey) !== next) return;
      this.chains.delete(job.sessionKey);
      this.waiting.delete(job.sessionKey);
    });
  }
}

import { anyVoiceLive } from "../sessions/call-binding.ts";
/**
 * Says so when the daemon's main thread stops for a while.
 *
 * Everything the daemon does shares one thread: a call's audio, its turn
 * taking and Edmund's speech included. One synchronous query held it for a
 * median of 15.6 s every ten minutes for two weeks (2026-10-29 to 11-12), and
 * nothing recorded that it had: on a call it showed only as a caller talking
 * to nobody for 22 s. A timer that should fire every 100 ms and fires late
 * was stopped for that long, whatever stopped it.
 *
 * Reported from half a second while a call is up, when half a second is
 * heard. With no call up only a long stop is: the recall indexer's tick
 * stops the thread for a second or two every minute, and a line a minute
 * about that would bury the one that matters.
 *
 * Short stops that add up are reported too, once a window (ten minutes):
 * the share of the window the thread was held, the longest single hold, and
 * the time synchronous child processes took, by command. Quitting FaceTime
 * with `osascript` every 8 s held the thread 8% of the time for hours
 * (2026-12-02 and 12-03), every stop under the threshold above, and nothing
 * said so.
 */
import { every } from "../util/every.ts";
import { onSyncSpawn } from "../util/log-instrument.ts";

export type LoopLagOptions = {
  intervalMs?: number;
  /** Late by more than this is reported while a call is live. */
  thresholdMs?: number;
  /** ...and by more than this when none is. */
  idleThresholdMs?: number;
  /** A call is live: reported with the stall, since that is who heard it. */
  onCall: () => boolean;
  report: (stall: { ms: number; onCall: boolean }) => void;
  /** How long a busy window is; 10 minutes. */
  windowMs?: number;
  /** Told at the end of every window. */
  onWindow?: (window: LoopWindow) => void;
  now?: () => number;
};

export type LoopWindow = {
  /** How long the window was. */
  ms: number;
  /** Time the thread was held past the timer's schedule. */
  busyMs: number;
  /** busyMs / ms. */
  share: number;
  /** The longest single hold. */
  maxMs: number;
  /** When it ended, in Unix ms, to look up what else the logs have for that moment. */
  maxAtMs: number;
  /** Synchronous child processes in the window, by command, longest first. */
  spawns: { command: string; count: number; ms: number }[];
};

/** Lateness under this is timer jitter, not work. */
const JITTER_MS = 5;
/** A window this busy is a warning. */
const BUSY_WARN_SHARE = 0.03;

/** The `[loop] busy` line for a window. */
export function describeWindow(w: LoopWindow): { text: string; warn: boolean } {
  const top = w.spawns
    .slice(0, 3)
    .map((s) => `${s.command}:${s.count}x/${Math.round(s.ms)}ms`)
    .join(",");
  const text = `[loop] busy share=${(w.share * 100).toFixed(1)}% busy_ms=${Math.round(w.busyMs)} max_ms=${Math.round(w.maxMs)}${w.maxMs > 0 ? ` max_at=${new Date(w.maxAtMs).toISOString().slice(11, 23)}Z` : ""} window_s=${Math.round(w.ms / 1000)}${top ? ` sync_spawns=${top}` : ""}`;
  return { text, warn: w.share >= BUSY_WARN_SHARE };
}

export class LoopLagMonitor {
  private readonly intervalMs: number;
  private readonly thresholdMs: number;
  private readonly idleThresholdMs: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private expectedAt = 0;
  private readonly windowMs: number;
  private windowStart = 0;
  private busyMs = 0;
  private maxMs = 0;
  private maxAtMs = 0;
  private spawns = new Map<string, { count: number; ms: number }>();

  constructor(private readonly options: LoopLagOptions) {
    this.intervalMs = options.intervalMs ?? 100;
    this.thresholdMs = options.thresholdMs ?? 500;
    this.idleThresholdMs = options.idleThresholdMs ?? 5_000;
    this.now = options.now ?? (() => performance.now());
    this.windowMs = options.windowMs ?? 600_000;
  }

  start(): void {
    if (this.timer) return;
    this.expectedAt = this.now() + this.intervalMs;
    this.windowStart = this.now();
    this.timer = every(this.intervalMs, "measure the loop", () => this.beat());
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One timer firing; public so a test can drive it with its own clock. */
  beat(): void {
    const now = this.now();
    const late = now - this.expectedAt;
    this.expectedAt = now + this.intervalMs;
    const onCall = this.options.onCall();
    if (late > (onCall ? this.thresholdMs : this.idleThresholdMs)) {
      this.options.report({ ms: Math.round(late), onCall });
    }
    if (late > JITTER_MS) {
      this.busyMs += late - JITTER_MS;
      if (late > this.maxMs) {
        this.maxMs = late;
        this.maxAtMs = Date.now();
      }
    }
    const elapsed = now - this.windowStart;
    if (elapsed >= this.windowMs) {
      this.options.onWindow?.({
        ms: elapsed,
        busyMs: this.busyMs,
        share: this.busyMs / elapsed,
        maxMs: this.maxMs,
        maxAtMs: this.maxAtMs,
        spawns: [...this.spawns]
          .map(([command, v]) => ({ command, ...v }))
          .sort((a, b) => b.ms - a.ms),
      });
      this.windowStart = now;
      this.busyMs = 0;
      this.maxMs = 0;
      this.spawns.clear();
    }
  }

  /** A synchronous child process held the thread for `ms`. */
  noteSyncSpawn(command: string, ms: number): void {
    const name = command.split("/").pop() || command;
    const seen = this.spawns.get(name) ?? { count: 0, ms: 0 };
    seen.count += 1;
    seen.ms += ms;
    this.spawns.set(name, seen);
  }
}

/**
 * The daemon's own. Started before the rest of the boot, so that a boot step
 * that holds the thread is reported like anything else that does: until
 * 2026-11-26 it started after recall was wired, and the 37 s every start spent
 * there never appeared in any log.
 */
export function startLoopLag(): LoopLagMonitor {
  const monitor = new LoopLagMonitor({
    onCall: anyVoiceLive,
    report: ({ ms, onCall }) =>
      console.warn(`[loop] main thread stopped ms=${ms}${onCall ? " during_call=true" : ""}`),
    onWindow: (window) => {
      const { text, warn } = describeWindow(window);
      if (warn) console.warn(text);
      else console.log(text);
    },
  });
  onSyncSpawn((command, ms) => monitor.noteSyncSpawn(command, ms));
  monitor.start();
  return monitor;
}

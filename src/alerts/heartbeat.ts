import { every } from "../util/every.ts";
/**
 * Beats to the watch outside the Mac (`scripts/heartbeat-watch/worker.ts`).
 *
 * Nothing on this machine can report a hang of this machine. The watch texts
 * the operator when the beats stop, so a beat has to stop when the daemon
 * does: it is sent from the daemon's own thread on a plain timer, and a
 * thread held for longer than the watch's limit misses its beats the same
 * way a dead process does.
 *
 * A failed beat is said once, and its end once; the watch, not this file,
 * decides what a run of them means.
 */
import { log } from "../util/log.ts";

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export type HeartbeatOptions = {
  url: string;
  secret: string;
  everyMs: number;
  /** A beat that takes longer than this has failed. */
  timeoutMs?: number;
  fetcher?: Fetcher;
};

export type Heartbeat = {
  /** Send one beat now. True when the watch took it. */
  beat(): Promise<boolean>;
  stop(): void;
};

export function startHeartbeat(options: HeartbeatOptions): Heartbeat {
  const fetcher: Fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const endpoint = `${options.url.replace(/\/+$/, "")}/beat`;
  const timeoutMs = options.timeoutMs ?? 15_000;
  let failures = 0;
  let inFlight = false;

  const beat = async (): Promise<boolean> => {
    if (inFlight) return false;
    inFlight = true;
    let problem: string | null = null;
    try {
      const res = await fetcher(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.secret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pid: process.pid }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status !== 204) problem = `the watch answered ${res.status}`;
    } catch (err) {
      problem = (err as Error).message;
    } finally {
      inFlight = false;
    }
    if (problem) {
      failures += 1;
      if (failures === 1) log.warn("heartbeat", `beat did not reach the watch: ${problem}`);
      return false;
    }
    if (failures > 0) {
      log.info("heartbeat", "beats reaching the watch again", { missed: failures });
    }
    failures = 0;
    return true;
  };

  void beat();
  const timer = every(options.everyMs, "heartbeat", () => beat());
  timer.unref?.();
  return { beat, stop: () => clearInterval(timer) };
}

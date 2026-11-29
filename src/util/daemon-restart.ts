/**
 * Restarting the daemon on purpose: what every side of it shares.
 *
 * The assistant changes its own source and restarts the daemon to load it.
 * Until 2026-11-26 there was no supported way to do that from a turn, so it
 * wrote a script: wait for the log to go quiet, `launchctl kickstart -k`,
 * exit. That morning the next start was refused by a boot check, launchd
 * retried every 30 s, and nothing said so: the reminder to see how the
 * restart went had been scheduled inside the daemon that never came back.
 * It stayed down until the operator noticed.
 *
 * Three things were missing, and each is a piece here:
 *
 *  - Asking first whether the next start can succeed (`preflightBoot`): the
 *    daemon's own entry point is started with `EDMUND_PREFLIGHT=1`, loads
 *    every module it would load, runs the checks that refuse a start, and
 *    exits before it touches anything. A restart into a start that would be
 *    refused is never begun.
 *  - Knowing the daemon came back (`markDaemonReady`, `waitForDaemon`): the
 *    daemon writes a small file when its boot is done, and whoever restarted
 *    it waits for that file to name a new process.
 *  - Someone outside the daemon to wait (`scripts/restart-supervisor.ts`),
 *    because the daemon cannot report its own failure to start.
 *
 * A request is a file (`state/restart.json`). It outlives the restart, so the
 * daemon that comes back finds it and tells whoever asked how it went.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DAEMON_LABEL = "com.edmund-harness";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..");
/** What launchd runs, and what a preflight runs with `EDMUND_PREFLIGHT=1`. */
export const DAEMON_ENTRY = join(REPO_ROOT, "src", "main.ts");
export const SUPERVISOR_SCRIPT = join(REPO_ROOT, "scripts", "restart-supervisor.ts");

export type RestartRequest = {
  id: string;
  /** Why, in the asker's words. Shown in the log and in what the operator is sent. */
  reason: string;
  /** The conversation that asked, which is told how it went. */
  sessionKey: string | null;
  requestedAtMs: number;
  /** Not after this: a daemon that never goes quiet drops the request. */
  deadlineMs: number;
  /** Set when the daemon hands itself to the supervisor. */
  startedAtMs?: number;
  /** The daemon that was running when it did. */
  oldPid?: number;
  /** Set by the supervisor when the daemon did not come back in time. */
  failure?: { atMs: number; error: string; operatorTold: boolean };
};

export function restartRequestPath(dataDir: string): string {
  return join(dataDir, "state", "restart.json");
}

function readyMarkerPath(dataDir: string): string {
  return join(dataDir, "run", "daemon-ready.json");
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Whole or not at all: a reader never sees half a file. */
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readRestartRequest(dataDir: string): RestartRequest | null {
  const request = readJson<RestartRequest>(restartRequestPath(dataDir));
  return request && typeof request.id === "string" ? request : null;
}

export function writeRestartRequest(dataDir: string, request: RestartRequest): void {
  writeJson(restartRequestPath(dataDir), request);
}

export function clearRestartRequest(dataDir: string): void {
  rmSync(restartRequestPath(dataDir), { force: true });
}

/**
 * Ask for a restart. One at a time: while a request is waiting, a second ask
 * answers with the first, which will load whatever is on disk when it runs.
 */
export function requestRestart(
  dataDir: string,
  ask: { reason: string; sessionKey: string | null; maxWaitMs: number; nowMs?: number },
): { request: RestartRequest; alreadyWaiting: boolean } {
  const waiting = readRestartRequest(dataDir);
  if (waiting) return { request: waiting, alreadyWaiting: true };
  const now = ask.nowMs ?? Date.now();
  const request: RestartRequest = {
    id: `restart_${new Date(now).toISOString().replace(/[-:.]/g, "").slice(0, 15)}`,
    reason: ask.reason.trim(),
    sessionKey: ask.sessionKey,
    requestedAtMs: now,
    deadlineMs: now + ask.maxWaitMs,
  };
  writeRestartRequest(dataDir, request);
  return { request, alreadyWaiting: false };
}

export type DaemonReady = {
  pid: number;
  /** When this process began its boot. */
  bootStartedMs: number;
  /** When it finished: watching for messages, catch-up queued. */
  readyAtMs: number;
};

/** The daemon says its boot is done. Called once, when it is. */
export function markDaemonReady(
  dataDir: string,
  bootStartedMs: number,
  pid: number = process.pid,
  nowMs: number = Date.now(),
): DaemonReady {
  const ready: DaemonReady = { pid, bootStartedMs, readyAtMs: nowMs };
  writeJson(readyMarkerPath(dataDir), ready);
  return ready;
}

export function readDaemonReady(dataDir: string): DaemonReady | null {
  const ready = readJson<DaemonReady>(readyMarkerPath(dataDir));
  return ready && typeof ready.pid === "number" ? ready : null;
}

/** Asked of the system, never remembered: bun keeps the first `process.ppid`
 *  it read, and a pid in a file says nothing about now. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type Preflight = { ok: true; ms: number } | { ok: false; ms: number; detail: string };

/** What the entry point prints when every check passed. */
export const PREFLIGHT_OK = "[preflight] ok";

/** The part of a failed start's output that says why. */
function whyItFailed(output: string): string {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const errors = lines.filter((l) => /^(error|[A-Za-z]*Error):/.test(l));
  const said = errors.length > 0 ? errors.slice(-2).join(" | ") : lines.slice(-3).join(" | ");
  return (said || "it exited without saying why").slice(0, 600);
}

/**
 * Would the daemon start? Runs its entry point with `EDMUND_PREFLIGHT=1`
 * from the checkout, as launchd does without it: every module is loaded, so
 * a file that does not parse or an import that does not resolve fails here,
 * and the checks that refuse a start are run. It changes nothing and exits
 * before the daemon would open a database, a log or a socket.
 */
export async function preflightBoot(
  repoRoot: string = REPO_ROOT,
  opts: { entry?: string; timeoutMs?: number } = {},
): Promise<Preflight> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([process.execPath, opts.entry ?? join(repoRoot, "src", "main.ts")], {
      cwd: repoRoot,
      env: { ...process.env, EDMUND_PREFLIGHT: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    return { ok: false, ms: ms(), detail: `could not be started: ${(err as Error).message}` };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(),
      child.exited,
    ]);
    if (timedOut) {
      return {
        ok: false,
        ms: ms(),
        detail: `no answer in ${Math.round(timeoutMs / 1000)} s; a module may be doing work as it loads`,
      };
    }
    if (code === 0 && out.includes(PREFLIGHT_OK)) return { ok: true, ms: ms() };
    return {
      ok: false,
      ms: ms(),
      detail:
        code === 0
          ? "the entry point exited without running the checks: it does not know EDMUND_PREFLIGHT"
          : whyItFailed(`${out}\n${err}`),
    };
  } finally {
    clearTimeout(timer);
  }
}

export type LaunchdState = {
  running: boolean;
  pid: number | null;
  /** How many times launchd has started the job. */
  runs: number | null;
  lastExit: number | null;
};

/** What launchd says about a job, or null when it does not know the job. */
export function launchdState(
  label: string = DAEMON_LABEL,
  launchctl = "launchctl",
): LaunchdState | null {
  try {
    const run = Bun.spawnSync([launchctl, "print", `gui/${process.getuid?.() ?? 0}/${label}`], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (run.exitCode !== 0) return null;
    const text = run.stdout.toString();
    const number = (re: RegExp) => {
      const m = text.match(re);
      return m?.[1] ? Number.parseInt(m[1], 10) : null;
    };
    return {
      running: /^\s*state = running/m.test(text),
      pid: number(/^\s*pid = (\d+)/m),
      runs: number(/^\s*runs = (\d+)/m),
      lastExit: number(/^\s*last exit code = (-?\d+)/m),
    };
  } catch {
    return null;
  }
}

/** How much launchd has kept of a job's stderr so far: where to read from later. */
export function errLogSize(errLogPath: string): number {
  try {
    return statSync(errLogPath).size;
  } catch {
    return 0;
  }
}

/**
 * Why the last start failed, from what launchd kept of its stderr: the last
 * line that names an error, or the last line at all. `sinceByte` is the
 * file's size before the restart, so that only what these starts said is
 * read: the file keeps every earlier failure too, and the newest of those is
 * not the reason for this one.
 */
export function lastStartError(errLogPath: string, sinceByte = 0): string | null {
  try {
    if (!existsSync(errLogPath)) return null;
    const whole = readFileSync(errLogPath);
    // Shorter than it was: rotated since, and all of it is new.
    const text = whole
      .subarray(sinceByte <= whole.length ? sinceByte : 0)
      .toString("utf8")
      .slice(-16_384);
    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const errors = lines.filter((l) => /^(error|[A-Za-z]*Error|panic):/i.test(l));
    const line = errors.at(-1) ?? lines.at(-1);
    return line ? line.slice(0, 400) : null;
  } catch {
    return null;
  }
}

export type WaitResult =
  | { ok: true; ready: DaemonReady; ms: number }
  | { ok: false; ms: number; why: "not ready in time" | "it keeps exiting"; exits: number };

/**
 * Wait for a daemon other than `notPid` to say it is ready. Gives up at
 * `timeoutMs`, or sooner once launchd has started the job `giveUpAfterStarts`
 * more times than it had when the wait began: a start that is refused exits
 * at once, and launchd tries again every 30 s for ever.
 */
export async function waitForDaemon(
  dataDir: string,
  opts: {
    notPid: number | null;
    /** Only a boot that finished after this counts. */
    afterMs: number;
    timeoutMs: number;
    pollMs?: number;
    giveUpAfterStarts?: number;
    state?: () => LaunchdState | null;
    alive?: (pid: number) => boolean;
    nowMs?: () => number;
  },
): Promise<WaitResult> {
  const now = opts.nowMs ?? Date.now;
  const state = opts.state ?? (() => launchdState());
  const alive = opts.alive ?? pidAlive;
  const began = now();
  const startsAtFirst = state()?.runs ?? null;
  let exits = 0;
  for (;;) {
    const ready = readDaemonReady(dataDir);
    if (ready && ready.pid !== opts.notPid && ready.readyAtMs >= opts.afterMs && alive(ready.pid)) {
      return { ok: true, ready, ms: now() - began };
    }
    const runs = state()?.runs ?? null;
    if (startsAtFirst !== null && runs !== null) exits = Math.max(0, runs - startsAtFirst);
    if (opts.giveUpAfterStarts !== undefined && exits >= opts.giveUpAfterStarts) {
      return { ok: false, ms: now() - began, why: "it keeps exiting", exits };
    }
    if (now() - began >= opts.timeoutMs) {
      return { ok: false, ms: now() - began, why: "not ready in time", exits };
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 1_000));
  }
}

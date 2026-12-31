/**
 * The daemon's side of a restart that was asked for (util/daemon-restart.ts).
 *
 * A request waits here until nothing is running: no turn in any
 * conversation, no call, and the same a little later, since a message that
 * has just arrived is not a turn yet. Then the start is tried without
 * starting (`preflightBoot`), and only if that passes is the daemon handed to
 * the supervisor, a process of its own that restarts it and waits to see it
 * come back.
 *
 * The daemon that comes back finds the request still on disk. That is how it
 * knows it is the answer to one, and it tells the conversation that asked.
 */
import { spawn } from "node:child_process";
import {
  type Preflight,
  REPO_ROOT,
  type RestartRequest,
  SUPERVISOR_SCRIPT,
  clearRestartRequest,
  preflightBoot,
  readRestartRequest,
  writeRestartRequest,
} from "../util/daemon-restart.ts";
import { every } from "../util/every.ts";
import { log } from "../util/log.ts";

/** Quiet for this long before a restart: a burst of messages is over, and a
 *  message that just arrived has become a turn. */
const QUIET_MS = 15_000;
const POLL_MS = 2_000;
/** A daemon still alive this long after handing itself over was never restarted. */
const HANDOVER_MS = 120_000;

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });

const seconds = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
};

export type RestartWatchDeps = {
  dataDir: string;
  logsDir: string;
  repoRoot?: string;
  /** Nothing is running that a restart would cut off. */
  isIdle: () => boolean;
  /** Wake a conversation with a note, as a reminder or a finished agent does. */
  notify: (sessionKey: string, event: string) => void;
  preflight?: (repoRoot: string) => Promise<Preflight>;
  /** Start the process that restarts the daemon and watches it come back. */
  startSupervisor?: (request: RestartRequest) => void;
  quietMs?: number;
  pollMs?: number;
  nowMs?: () => number;
};

function defaultSupervisor(deps: RestartWatchDeps): (request: RestartRequest) => void {
  return (request) => {
    // Its own session and group, like a turn worker: launchd ends the
    // daemon's process group when it restarts the daemon, and this has to
    // outlive that.
    const child = spawn(
      process.execPath,
      [
        SUPERVISOR_SCRIPT,
        "--data-dir",
        deps.dataDir,
        "--logs-dir",
        deps.logsDir,
        "--old-pid",
        String(request.oldPid ?? process.pid),
      ],
      { cwd: deps.repoRoot ?? REPO_ROOT, detached: true, stdio: "ignore" },
    );
    child.unref();
  };
}

/**
 * Watch for a request and carry it out when the daemon is quiet. `tick` is
 * what the timer runs; a test calls it with its own clock.
 */
export function startRestartWatch(deps: RestartWatchDeps): {
  stop: () => void;
  tick: () => Promise<void>;
} {
  const now = deps.nowMs ?? Date.now;
  const quietMs = deps.quietMs ?? QUIET_MS;
  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  const preflight = deps.preflight ?? ((root: string) => preflightBoot(root));
  const startSupervisor = deps.startSupervisor ?? defaultSupervisor(deps);
  let quietSince: number | null = null;
  let checking = false;

  const tell = (request: RestartRequest, event: string) => {
    if (request.sessionKey) deps.notify(request.sessionKey, event);
  };

  const tick = async (): Promise<void> => {
    if (checking) return;
    const request = readRestartRequest(deps.dataDir);
    if (!request) {
      quietSince = null;
      return;
    }
    if (request.startedAtMs !== undefined) {
      // Handed over. If this daemon is still here long after, the restart
      // never happened, and saying nothing would leave the asker waiting.
      if (request.oldPid === process.pid && now() - request.startedAtMs > HANDOVER_MS) {
        clearRestartRequest(deps.dataDir);
        log.warn("restart", "handed over but never restarted; request dropped", { id: request.id });
        tell(
          request,
          `[Daemon restart did not happen] You asked to restart the daemon (${request.reason}). It was handed to the restart supervisor at ${clock(request.startedAtMs)} and is still the same process: nothing was restarted, and the code on disk is not loaded. The supervisor's own account is in logs/services/restart.log. Read it before asking again.`,
        );
      }
      return;
    }
    if (now() > request.deadlineMs) {
      clearRestartRequest(deps.dataDir);
      log.warn("restart", "never quiet before the deadline; request dropped", { id: request.id });
      tell(
        request,
        `[Daemon restart not done] You asked to restart the daemon (${request.reason}) ${seconds(now() - request.requestedAtMs)} ago. There was never a quiet moment: some conversation or call was running the whole time. Nothing was restarted, and the code on disk is not loaded. Ask again when it matters, with a longer wait if it should keep trying.`,
      );
      return;
    }
    if (!deps.isIdle()) {
      quietSince = null;
      return;
    }
    quietSince ??= now();
    if (now() - quietSince < quietMs) return;

    checking = true;
    try {
      const result = await preflight(repoRoot);
      // The check takes a moment, and a message may have come in during it.
      if (!deps.isIdle()) {
        quietSince = null;
        return;
      }
      if (!result.ok) {
        clearRestartRequest(deps.dataDir);
        log.warn("restart", "the next start would fail; not restarting", {
          id: request.id,
          detail: result.detail,
        });
        tell(
          request,
          `[Daemon restart refused] You asked to restart the daemon (${request.reason}). It was not restarted, because the next start would fail: ${result.detail}\n\nThe daemon is still running what it was running before, so nothing is down. Fix that, then ask again.`,
        );
        return;
      }
      const handed: RestartRequest = { ...request, startedAtMs: now(), oldPid: process.pid };
      writeRestartRequest(deps.dataDir, handed);
      log.info("restart", "quiet and the next start checks out; restarting", {
        id: request.id,
        reason: request.reason,
        waited_s: Math.round((now() - request.requestedAtMs) / 1000),
        preflight_ms: result.ms,
      });
      startSupervisor(handed);
    } catch (err) {
      log.error("restart", "restart attempt failed", { err: (err as Error).message });
    } finally {
      checking = false;
    }
  };

  const timer = every(deps.pollMs ?? POLL_MS, "look for a restart request", () => tick());
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
}

/**
 * At the end of a boot: if a restart was asked for, this daemon is the
 * answer to it. Tell whoever asked, and clear the request. Returns what was
 * reported, for the log.
 */
export function reportRestartAtBoot(deps: {
  dataDir: string;
  bootStartedMs: number;
  notify: (sessionKey: string, event: string) => void;
  nowMs?: number;
}): { id: string; downMs: number | null; failedFirst: boolean } | null {
  const request = readRestartRequest(deps.dataDir);
  if (!request) return null;
  // Asked of this very process and not yet carried out: still waiting.
  if (request.startedAtMs === undefined && request.requestedAtMs > deps.bootStartedMs) return null;
  if (request.oldPid === process.pid) return null;
  clearRestartRequest(deps.dataDir);
  const now = deps.nowMs ?? Date.now();
  const downMs = request.startedAtMs !== undefined ? now - request.startedAtMs : null;
  const lines: string[] = [];
  if (request.startedAtMs === undefined) {
    lines.push(
      `[Daemon restart finished] You asked to restart the daemon (${request.reason}). Before that request ran, the daemon was restarted another way, at ${clock(deps.bootStartedMs)}. It is up, and running the code and config that are on disk now.`,
    );
  } else if (request.failure) {
    lines.push(
      `[Daemon restart finished, after failing] You asked to restart the daemon (${request.reason}). It was stopped at ${clock(request.startedAtMs)} and did not start again for ${seconds(downMs ?? 0)}: nobody was answered in that time.`,
      `What the failed starts said: ${request.failure.error}`,
      request.failure.operatorTold
        ? "The operator was texted when it failed."
        : "The operator could NOT be texted about it (no SMS is set up), so tell them now.",
      "It is up now, and running the code and config on disk. Say what went wrong and what fixed it, in a line or two.",
    );
  } else {
    lines.push(
      `[Daemon restart finished] You asked to restart the daemon (${request.reason}). It was stopped at ${clock(request.startedAtMs)} and was answering again ${seconds(downMs ?? 0)} later. It is running the code and config on disk now.`,
      "If someone is waiting to hear that, tell them in a line. If you restarted to load a change, this is the moment to check that the change does what it should.",
    );
  }
  if (request.sessionKey) deps.notify(request.sessionKey, lines.join("\n"));
  return { id: request.id, downMs, failedFirst: request.failure !== undefined };
}

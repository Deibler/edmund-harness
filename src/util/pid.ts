import { runCommand } from "./run-command.ts";

/** The command line of a process, or "" when there is none. A pid read from a
 *  file may belong to something else by now: ask this before signaling it. */
export async function commandOf(pid: number): Promise<string> {
  const ps = await runCommand(["/bin/ps", "-o", "command=", "-p", String(pid)], {
    timeoutMs: 5_000,
  });
  return ps.code === 0 ? ps.stdout.trim() : "";
}

/**
 * Whether a process is there now. Asked of the system, never remembered: bun
 * keeps the first `process.ppid` it read, and a pid in a file says nothing
 * about now. One that belongs to another user (EPERM) is there.
 */
export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Signal a process that was started detached, and everything it started. Such
 * a process leads a group whose id is its own pid, and only the group is
 * signaled: once the group is gone (ESRCH) so is the process, and the bare
 * pid may belong to a stranger by now. A pid that is not positive is never
 * signaled, because `kill(-0)` is the caller's own group. `0` only asks.
 * True when there was a group to signal.
 */
export function signalGroup(pid: number | null | undefined, signal: NodeJS.Signals | 0): boolean {
  if (!pid || pid <= 0) return false;
  try {
    return process.kill(-pid, signal);
  } catch {
    return false;
  }
}

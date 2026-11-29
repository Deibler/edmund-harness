/**
 * launchctl + service.sh wrapper. One place to call shell, one place to parse
 * launchctl's output format.
 */

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DASHBOARD_LABEL, FISHING_LABEL, HARNESS_LABEL, REPO, SERVICE_SH } from "./paths.ts";

export type Svc = "harness" | "dashboard" | "fishing";

/**
 * What start, stop and restart act on: the three services, and the kitchen
 * host (kitchen sites and the shelf, behind the one named tunnel) on a machine
 * where it is installed.
 */
export type Unit = Svc | "kitchen-host";

export type SvcState = {
  label: string;
  loaded: boolean;
  running: boolean;
  pid: number | null;
  lastExit: number | null;
};

const KITCHEN_HOST_LABEL = "com.edmund-harness.kitchen-host";

function labelFor(unit: Unit): string {
  if (unit === "harness") return HARNESS_LABEL;
  if (unit === "fishing") return FISHING_LABEL;
  if (unit === "kitchen-host") return KITCHEN_HOST_LABEL;
  return DASHBOARD_LABEL;
}

/**
 * service.sh argv prefix for a service's op. The harness is the bare verb
 * (`install`); the dashboard is namespaced (`dashboard install`).
 */
function svcArgs(unit: Unit, op: string): string[] {
  return unit === "harness" ? [op] : [unit, op];
}

let uid: string | null = null;
function domain(): string {
  uid ??= String(process.getuid?.() ?? spawnSync("id", ["-u"]).stdout.toString().trim());
  return `gui/${uid}`;
}

export function svcState(unit: Unit): SvcState {
  const label = labelFor(unit);
  const r = spawnSync("launchctl", ["print", `${domain()}/${label}`], { encoding: "utf8" });
  if (r.status !== 0) {
    return { label, loaded: false, running: false, pid: null, lastExit: null };
  }
  const raw = r.stdout;
  const pidM = raw.match(/pid\s*=\s*(\d+)/);
  const stateM = raw.match(/state\s*=\s*(\w+)/);
  const exitM = raw.match(/last exit code\s*=\s*(-?\d+)/);
  return {
    label,
    loaded: true,
    running: stateM?.[1] === "running",
    pid: pidM?.[1] ? Number.parseInt(pidM[1], 10) : null,
    lastExit: exitM?.[1] ? Number.parseInt(exitM[1], 10) : null,
  };
}

/** True when the unit's plist is in ~/Library/LaunchAgents: launchd loads it
 *  at login, and `start` can load it now. */
export function installed(unit: Unit): boolean {
  return existsSync(join(homedir(), "Library", "LaunchAgents", `${labelFor(unit)}.plist`));
}

export function localPids(svc: Svc): number[] {
  const pattern =
    svc === "harness"
      ? "bun run.*src/main.ts"
      : svc === "fishing"
        ? "fishctl serve"
        : "bun.*dashboard/server/main.ts";
  const r = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" });
  if (r.status !== 0) return [];
  return r.stdout
    .trim()
    .split("\n")
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n));
}

export type ServiceResult = { ok: boolean; out: string };

/** An unload waits up to 30 s for a job that will not go (service.sh). A
 *  shorter limit here reported a slow stop as a failed one. */
const SERVICE_TIMEOUT_MS = 45_000;

function runService(...args: string[]): ServiceResult {
  const r = spawnSync("/bin/bash", [SERVICE_SH, ...args], {
    cwd: REPO,
    encoding: "utf8",
    timeout: SERVICE_TIMEOUT_MS,
  });
  return {
    ok: r.status === 0,
    out: [r.stdout, r.stderr].filter(Boolean).join("\n").trim(),
  };
}

/**
 * Run one service.sh operation without holding this process, in a session of
 * its own. A restart unloads the job and loads it again, and whatever ends
 * this command in between (Ctrl-C, a closed terminal, the daemon stopping the
 * tool call that ran it) must not leave the job unloaded. Its output goes to
 * a file, not a pipe: a pipe closes with this process, and the next line the
 * script printed would end it.
 */
export function serviceOp(unit: Unit, op: string): Promise<ServiceResult> {
  const logPath = join(tmpdir(), `edmund-service-${process.pid}-${unit}-${op}.log`);
  return new Promise((resolve) => {
    let fd: number;
    try {
      fd = openSync(logPath, "w", 0o600);
    } catch (err) {
      resolve({ ok: false, out: `could not open ${logPath}: ${(err as Error).message}` });
      return;
    }
    const said = (): string => {
      try {
        const out = readFileSync(logPath, "utf8").trim();
        rmSync(logPath, { force: true });
        return out;
      } catch {
        return "";
      }
    };
    const child = spawn("/bin/bash", [SERVICE_SH, ...svcArgs(unit, op)], {
      cwd: REPO,
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    closeSync(fd);
    const timer = setTimeout(() => {
      // Not killed: it is past the point where stopping it would help.
      resolve({ ok: false, out: `no answer after ${SERVICE_TIMEOUT_MS / 1000} s. ${said()}` });
    }, SERVICE_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, out: err.message });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out: said() });
    });
    child.unref();
  });
}

export function uninstall(svc: Svc): ServiceResult {
  return runService(...svcArgs(svc, "uninstall"));
}

export function killLocalPids(svc: Svc): number {
  const pids = localPids(svc).filter((pid) => pid !== process.pid);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  return pids.length;
}

/** Other agents of this harness that are loaded and that start, stop and
 *  restart leave alone (the tunnels), by label. */
export function otherLoadedAgents(managed: Unit[]): string[] {
  const r = spawnSync("launchctl", ["list"], { encoding: "utf8" });
  if (r.status !== 0) return [];
  const mine = new Set(managed.map(labelFor));
  return r.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length === 3 && cols[0] !== "-")
    .map((cols) => cols[2] ?? "")
    .filter((label) => label.startsWith(`${HARNESS_LABEL}.`) && !mine.has(label));
}

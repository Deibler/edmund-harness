/**
 * Stopping, starting and restarting the services, and saying what happened.
 *
 * Until 2026-11-29 each of the three commands asked launchd for something
 * and reported that it had asked. Measured that day, on this machine:
 *
 *  - `edmund stop` sent SIGTERM to a job launchd keeps alive. The daemon was
 *    back 25 ms after it exited, so nothing was ever stopped.
 *  - `edmund start` on a stopped service loaded the job and then restarted it,
 *    which killed the start in progress and made launchd hold the next one
 *    for 30 s. The command gave up waiting at 20 s and said "installed +
 *    started" with nothing running, once for each service in turn.
 *  - `edmund restart` within 30 s of the last start (a second restart, a
 *    restart after a crash) took each service down and waited out the same
 *    30 s, in silence, one service after another, then reported a failure for
 *    a restart that did happen.
 *
 * Here every service is handled at once, each step waits for the thing
 * itself (the process gone, the daemon's ready file, the port answering) and
 * the terminal shows where each one is while it waits. scripts/launchd/
 * service.sh holds what was learnt about launchd.
 */

import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pauseAgents, runnerAlive } from "../../src/agents/resume.ts";
import { AgentStore } from "../../src/agents/store.ts";
import { loadConfig } from "../../src/config/config.ts";
import * as intSettings from "../../src/integrations/settings.ts";
import {
  errLogSize,
  lastStartError,
  preflightBoot,
  waitForDaemon,
} from "../../src/util/daemon-restart.ts";
import { color, print } from "../ui.ts";
import {
  type Svc,
  type Unit,
  installed,
  killLocalPids,
  localPids,
  serviceOp,
  svcState,
} from "./launchctl.ts";
import { LOGS_DIR, REPO } from "./paths.ts";
import { classifyHolders, ensurePortFree, findPortPids } from "./ports.ts";
import { servicePort, serviceSignature } from "./preflight.ts";

function unitName(unit: Unit): string {
  if (unit === "harness") return "iMessage daemon";
  if (unit === "fishing") return "fishing data API";
  if (unit === "kitchen-host") return "kitchen host";
  return "dashboard";
}

type Outcome = "ok" | "fail" | "skip";

/** How one unit's operation ended, and anything worth a line of its own. */
export type Report = { unit: Unit; outcome: Outcome; notes: string[] };

/** How long a start may take before this says it has not come back. A
 *  healthy boot is ready in 5 to 7 s; one on a machine out of memory took 35. */
const DAEMON_READY_TIMEOUT_MS = 120_000;
const PORT_READY_TIMEOUT_MS = 45_000;

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function pidAlive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function until(done: () => boolean, timeoutMs: number, everyMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (done()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/**
 * One line a unit, showing where each is. On a terminal the lines are redrawn
 * in place with the seconds counting; anywhere else (a pipe, the assistant's
 * own shell) a line is printed when a unit moves on.
 */
export class Board {
  private rows = new Map<Unit, { text: string; outcome: Outcome | null; since: number }>();
  private drawn = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly tty: boolean;

  constructor(units: Unit[], tty = !!process.stdout.isTTY) {
    this.tty = tty;
    for (const unit of units) this.rows.set(unit, { text: "", outcome: null, since: Date.now() });
    if (this.tty) {
      this.draw();
      this.timer = setInterval(() => this.draw(), 200);
    }
  }

  /** The unit is now doing this. */
  doing(unit: Unit, text: string): void {
    const row = this.rows.get(unit);
    if (!row) return;
    const changed = row.text !== text;
    row.text = text;
    if (changed) row.since = Date.now();
    if (this.tty) this.draw();
    else if (changed) print(`${color.blue("›")} ${unitName(unit)}: ${text}`);
  }

  /** The unit is finished. */
  done(unit: Unit, outcome: Outcome, text: string): void {
    const row = this.rows.get(unit);
    if (!row) return;
    row.text = text;
    row.outcome = outcome;
    if (this.tty) this.draw();
    else print(this.line(unit));
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // The last draw is of whole lines: nothing is drawn over them again.
    if (this.tty) this.draw(false);
  }

  /** `room`: the most text the line may hold. A line that wraps would put
   *  the next redraw one row too low. */
  private line(unit: Unit, room = Number.POSITIVE_INFINITY): string {
    const row = this.rows.get(unit);
    if (!row) return "";
    const name = color.bold(unitName(unit).padEnd(18));
    const text = row.text.length > room ? `${row.text.slice(0, Math.max(0, room - 1))}…` : row.text;
    if (row.outcome === "ok") return `${color.green("✓")} ${name}${text}`;
    if (row.outcome === "fail") return `${color.red("✗")} ${name}${color.red(text)}`;
    if (row.outcome === "skip") return `${color.dim("·")} ${name}${color.dim(text)}`;
    const waited = Math.floor((Date.now() - row.since) / 1000);
    return `${color.blue("›")} ${name}${text || "waiting"}${waited >= 1 ? color.dim(`  ${waited} s`) : ""}`;
  }

  private draw(live = true): void {
    // Mark, name and the seconds counter take 30 columns between them.
    const room = live ? Math.max(20, (process.stdout.columns ?? 80) - 30) : undefined;
    let out = this.drawn > 0 ? `\x1b[${this.drawn}A` : "";
    for (const unit of this.rows.keys()) out += `\x1b[2K${this.line(unit, room)}\n`;
    this.drawn = this.rows.size;
    process.stdout.write(out);
  }
}

function dataDir(): string {
  return resolve(REPO, loadConfig(resolve(REPO, "config.toml")).paths.data_dir);
}

/** Turn workers the daemon wrote down and its watchdog has not yet stopped. */
function turnWorkersLeft(dir: string): number {
  try {
    return readdirSync(join(dir, "run", "turn-workers")).filter((f) => f.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

/** Sub-agents whose runners are up, read without opening the store to write. */
function runningAgents(dir: string): number {
  const path = join(dir, "db", "agents.db");
  if (!existsSync(path)) return 0;
  try {
    const db = new Database(path, { readonly: true });
    try {
      const rows = db
        .query("SELECT pid FROM agents WHERE status IN ('pending','running')")
        .all() as Array<{ pid: number | null }>;
      return rows.filter((r) => runnerAlive(r.pid)).length;
    } finally {
      db.close();
    }
  } catch {
    return 0;
  }
}

/** Sub-agents the daemon started again as it booted, since `sinceMs`. */
function agentsResumedSince(dir: string, sinceMs: number): number {
  const path = join(dir, "db", "agents.db");
  if (!existsSync(path)) return 0;
  try {
    const db = new Database(path, { readonly: true });
    try {
      const row = db
        .query("SELECT COUNT(*) AS n FROM agents WHERE resumed_at >= ?")
        .get(sinceMs) as {
        n: number;
      } | null;
      return row?.n ?? 0;
    } finally {
      db.close();
    }
  } catch {
    // A store from before runs could be resumed has no such column.
    return 0;
  }
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * What is left once the daemon is gone. Its turn workers are stopped by its
 * watchdog within a couple of seconds. Sub-agents are detached and would work
 * on with nobody to report to, so they are paused, marked for the next
 * daemon to resume in the conversations they were in.
 */
export async function afterDaemonStopped(notes: string[]): Promise<string> {
  let dir: string;
  try {
    dir = dataDir();
  } catch {
    return "";
  }
  const workersGone = await until(() => turnWorkersLeft(dir) === 0, 6_000, 150);
  if (!workersGone) {
    notes.push(
      `${plural(turnWorkersLeft(dir), "turn worker")} still listed in data/run/turn-workers; the next start stops whatever is left.`,
    );
  }
  if (!existsSync(join(dir, "db", "agents.db")) || runningAgents(dir) === 0) return "";
  const store = new AgentStore(dir);
  try {
    const paused = await pauseAgents(store);
    return paused.length > 0
      ? `, ${plural(paused.length, "sub-agent")} paused (resumed at the next start)`
      : "";
  } catch (err) {
    notes.push(`sub-agents could not be paused: ${(err as Error).message}`);
    return "";
  } finally {
    store.close();
  }
}

async function stopUnit(unit: Unit, board: Board): Promise<Report> {
  const notes: string[] = [];
  const began = Date.now();
  const before = svcState(unit);
  const svc: Svc | null = unit === "kitchen-host" ? null : unit;
  if (!before.loaded) {
    const strays = svc ? killLocalPids(svc) : 0;
    if (strays > 0) await until(() => (svc ? localPids(svc).length === 0 : true), 3_000);
    const extra = unit === "harness" ? await afterDaemonStopped(notes) : "";
    board.done(
      unit,
      strays > 0 || extra ? "ok" : "skip",
      strays > 0
        ? `was not under launchd; stopped ${plural(strays, "copy")} started by hand${extra}`
        : `already stopped${extra}`,
    );
    return { unit, outcome: "ok", notes };
  }
  board.doing(unit, "stopping");
  const r = await serviceOp(unit, "stop");
  if (!r.ok) {
    board.done(unit, "fail", `not stopped. ${r.out || "the unload did not finish"}`);
    return { unit, outcome: "fail", notes };
  }
  // launchd says the job is gone. The claim here is about the process.
  let gone = await until(() => !pidAlive(before.pid), 3_000, 50);
  if (!gone && before.pid) {
    try {
      process.kill(before.pid, "SIGKILL");
    } catch {}
    gone = await until(() => !pidAlive(before.pid), 2_000, 50);
  }
  if (svc && killLocalPids(svc) > 0) await until(() => localPids(svc).length === 0, 3_000);
  if (!gone || svcState(unit).loaded) {
    board.done(
      unit,
      "fail",
      `still running as pid ${before.pid} after ${seconds(Date.now() - began)}`,
    );
    return { unit, outcome: "fail", notes };
  }
  const took = Date.now() - began;
  const extra = unit === "harness" ? await afterDaemonStopped(notes) : "";
  board.done(unit, "ok", `stopped in ${seconds(took)}${extra}`);
  return { unit, outcome: "ok", notes };
}

/** RadarOmega has to be up with its debug port for the daemon's radar tools.
 *  Started without waiting: the daemon connects when the app is ready, and
 *  until 2026-11-29 a restart stood still for up to 20 s here first. */
async function radarOmegaInBackground(notes: string[]): Promise<void> {
  try {
    const ro = intSettings.radaromega(loadConfig());
    if (!ro.enabled) return;
    const up = await fetch(`http://127.0.0.1:${ro.cdp_port}/json`, {
      signal: AbortSignal.timeout(750),
    }).then(
      (res) => res.ok,
      () => false,
    );
    if (up) return;
    const script = resolve(resolve(ro.package_path), "launch.sh");
    if (!existsSync(script)) {
      notes.push(`RadarOmega is enabled, but its launch script is missing: ${script}`);
      return;
    }
    spawn(script, [String(ro.cdp_port)], { cwd: REPO, detached: true, stdio: "ignore" }).unref();
    notes.push("RadarOmega was not running; it is starting in the background.");
  } catch (err) {
    notes.push(`RadarOmega was not checked: ${(err as Error).message}`);
  }
}

/** Free a stopped unit's port of copies started by hand. A reason not to
 *  start, when something that is not ours holds it. */
async function portProblem(svc: Svc): Promise<string | null> {
  if (svc === "harness") return null;
  const port = servicePort(svc, loadConfig());
  if (port === null) return null;
  const foreign = classifyHolders(findPortPids(port), [], serviceSignature(svc)).filter(
    (h) => h.ownership === "foreign",
  );
  if (foreign.length > 0) {
    return `port ${port} is held by something else (pid ${foreign.map((h) => h.pid).join(", ")}: ${foreign[0]?.command.slice(0, 60)})`;
  }
  const { stillHeldBy } = await ensurePortFree(port, [], serviceSignature(svc));
  return stillHeldBy.length > 0
    ? `port ${port} is still held by pid ${stillHeldBy.join(", ")}`
    : null;
}

type Ready = { ok: true; pid: number | null } | { ok: false; why: string };

/** Wait for the unit to be doing its job, not for launchd to have been asked. */
async function waitReady(
  unit: Unit,
  from: { askedMs: number; oldPid: number | null; listeners: number[]; errLogBefore: number },
): Promise<Ready> {
  if (unit === "harness") {
    const errLog = resolve(LOGS_DIR, "services", "launchd.err.log");
    const back = await waitForDaemon(dataDir(), {
      notPid: from.oldPid,
      afterMs: from.askedMs,
      timeoutMs: DAEMON_READY_TIMEOUT_MS,
      pollMs: 200,
      giveUpAfterStarts: 2,
    });
    if (back.ok) return { ok: true, pid: back.ready.pid };
    const said = lastStartError(errLog, from.errLogBefore);
    return { ok: false, why: `${back.why}${said ? `. The last start said: ${said}` : ""}` };
  }
  const newPid = (): number | null => {
    const st = svcState(unit);
    return st.running && st.pid !== from.oldPid ? st.pid : null;
  };
  if (unit === "kitchen-host") {
    const up = await until(() => newPid() !== null, PORT_READY_TIMEOUT_MS, 150);
    if (!up) return { ok: false, why: "launchd has not started it" };
    // Up, and still up a moment later: a start that is refused exits at once.
    const pid = newPid();
    await new Promise((r) => setTimeout(r, 700));
    return newPid() === pid ? { ok: true, pid } : { ok: false, why: "it started and exited" };
  }
  const port = servicePort(unit, loadConfig());
  if (port === null) {
    const pid = newPid();
    return pid !== null ? { ok: true, pid } : { ok: false, why: "launchd has not started it" };
  }
  const answering = () =>
    newPid() !== null && findPortPids(port).some((pid) => !from.listeners.includes(pid));
  const up = await until(answering, PORT_READY_TIMEOUT_MS, 150);
  return up
    ? { ok: true, pid: newPid() }
    : { ok: false, why: `nothing is listening on port ${port}` };
}

function listenersOf(unit: Unit): number[] {
  if (unit === "harness" || unit === "kitchen-host") return [];
  try {
    const port = servicePort(unit, loadConfig());
    return port === null ? [] : findPortPids(port);
  } catch {
    return [];
  }
}

const ERR_LOG_HINT = "logs/services/launchd.err.log has what each start says";

async function bringUp(
  unit: Unit,
  op: "start" | "restart",
  board: Board,
  notes: string[],
): Promise<Outcome> {
  const began = Date.now();
  const before = svcState(unit);
  const svc: Svc | null = unit === "kitchen-host" ? null : unit;
  const verb = op === "restart" && before.loaded ? "restarted" : "started";

  if (unit === "harness") {
    board.doing(unit, "checking that it would start");
    const check = await preflightBoot(REPO);
    if (!check.ok) {
      board.done(
        unit,
        "fail",
        `not ${verb}: the daemon would not start. ${check.detail}${before.running ? " It is still running what it was running." : ""}`,
      );
      return "fail";
    }
    void radarOmegaInBackground(notes);
  }
  if (svc && !before.running) {
    const blocked = await portProblem(svc);
    if (blocked) {
      board.done(unit, "fail", `not ${verb}: ${blocked}`);
      return "fail";
    }
    if (svc === "harness" && killLocalPids(svc) > 0) {
      await until(() => localPids(svc).length === 0, 3_000);
    }
  }

  const from = {
    askedMs: Date.now(),
    oldPid: before.running ? before.pid : null,
    listeners: before.running ? listenersOf(unit) : [],
    errLogBefore: errLogSize(resolve(LOGS_DIR, "services", "launchd.err.log")),
  };
  const agentsBefore = unit === "harness" && op === "restart" ? runningAgents(dataDir()) : 0;
  board.doing(unit, verb === "restarted" ? "restarting" : "starting");
  const r = await serviceOp(unit, op);
  if (!r.ok) {
    board.done(unit, "fail", `not ${verb}. ${r.out || `service.sh ${op} failed`}`);
    return "fail";
  }
  board.doing(unit, unit === "harness" ? "booting" : "waiting for it to answer");
  const ready = await waitReady(unit, from);
  const took = seconds(Date.now() - began);
  if (!ready.ok) {
    board.done(unit, "fail", `${verb}, but NOT ready after ${took}: ${ready.why}`);
    if (unit === "harness") notes.push(`launchd tries again every 30 s. ${ERR_LOG_HINT}.`);
    return "fail";
  }
  let extra = "";
  if (unit === "harness") {
    const resumed = agentsResumedSince(dataDir(), from.askedMs);
    if (resumed > 0) extra = `, ${plural(resumed, "sub-agent")} resumed`;
    else if (agentsBefore > 0) extra = `, ${plural(agentsBefore, "sub-agent")} kept running`;
  }
  board.done(unit, "ok", `${verb}: ready in ${took} (pid ${ready.pid ?? "?"})${extra}`);
  return "ok";
}

async function startUnit(unit: Unit, board: Board): Promise<Report> {
  const notes: string[] = [];
  const st = svcState(unit);
  if (st.running) {
    board.done(unit, "skip", `already running (pid ${st.pid}); edmund restart bounces it`);
    return { unit, outcome: "skip", notes };
  }
  return { unit, outcome: await bringUp(unit, "start", board, notes), notes };
}

async function restartUnit(unit: Unit, board: Board): Promise<Report> {
  const notes: string[] = [];
  return { unit, outcome: await bringUp(unit, "restart", board, notes), notes };
}

/**
 * Run one operation on every unit at once and report. Sets a failing exit
 * code when any unit failed.
 */
export async function runLifecycle(
  op: "stop" | "start" | "restart",
  units: Unit[],
): Promise<Report[]> {
  print("");
  const board = new Board(units);
  const each = op === "stop" ? stopUnit : op === "start" ? startUnit : restartUnit;
  let reports: Report[];
  try {
    reports = await Promise.all(
      units.map((unit) =>
        each(unit, board).catch((err): Report => {
          board.done(unit, "fail", (err as Error).message);
          return { unit, outcome: "fail", notes: [] };
        }),
      ),
    );
  } finally {
    board.close();
  }
  for (const note of reports.flatMap((r) => r.notes))
    print(`${color.blue("›")} ${color.dim(note)}`);
  if (reports.some((r) => r.outcome === "fail")) process.exitCode = 1;
  return reports;
}

/** The kitchen host joins a command aimed at everything, where it is installed. */
export function withKitchenHost(svcs: Svc[], all: boolean): Unit[] {
  return all && installed("kitchen-host") ? [...svcs, "kitchen-host"] : svcs;
}

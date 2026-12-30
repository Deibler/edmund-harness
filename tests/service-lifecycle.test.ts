/**
 * scripts/launchd/service.sh against a launchd that behaves as the real one
 * was measured to (2026-11-29, with a throwaway job):
 *
 *  - `bootout` returns before the job is gone, and a `bootstrap` in that
 *    window fails with error 5. On 2026-10-29 that left the daemon unloaded
 *    until it was loaded by hand.
 *  - `kickstart -k` on a job started less than its ThrottleInterval ago
 *    stops it and then blocks for the rest of the interval, with the job
 *    down (29 s for a job 2 s old). A load after an unload starts at once.
 *  - `bootstrap` then `kickstart -k`, which every install did, kills the
 *    start in progress and waits out the interval.
 *  - `kill SIGTERM` stops a KeepAlive job for 25 ms.
 *
 * The fake keeps its state in files: the script calls launchctl from
 * subshells, which a shell variable would not survive.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "launchd", "service.sh");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Job = {
  /** loaded | gone */
  state?: "loaded" | "gone";
  /** launchd's own state line: running, or "spawn scheduled" while it holds a start back. */
  running?: boolean;
  /** `ps -o etime=` for the job's process. */
  etime?: string;
  /** Polls of `print` that still find the job after a bootout. */
  unloadPolls?: number;
  /** A job that never unloads. */
  stuck?: boolean;
  /** Bootstraps refused with error 5 before one works. */
  refuseLoads?: number;
  /** Rows in calls.db with no end time. */
  liveCalls?: number;
  env?: Record<string, string>;
};

function service(args: string, job: Job = {}): { code: number; calls: string[]; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "service-sh-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "scripts", "launchd"), { recursive: true });
  mkdirSync(join(repo, "data", "db"), { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  for (const label of [
    "com.edmund-harness",
    "com.edmund-harness.dashboard",
    "com.edmund-harness.kitchen-host",
  ]) {
    writeFileSync(
      join(repo, "scripts", "launchd", `${label}.plist`),
      "<string>__HARNESS_ROOT__</string>\n",
    );
  }
  writeFileSync(join(repo, "data", "db", "calls.db"), "");
  const fake = join(dir, "fake");
  mkdirSync(fake);
  writeFileSync(join(fake, "state"), `${job.state ?? "loaded"}\n`);
  writeFileSync(join(fake, "polls"), "0\n");
  writeFileSync(join(fake, "refused"), "0\n");
  writeFileSync(join(fake, "calls"), "");
  const run = Bun.spawnSync(
    [
      "bash",
      "-c",
      `set -euo pipefail
       source "$1"
       F="$2"
       launchctl() {
         # No program is started here: a wait polls this twenty times over, and
         # on a busy machine a few forks a poll took the test past its limit.
         local line="$*" tilde='~'
         line="\${line//gui\\/$UID/gui/N}"
         echo "\${line//$HOME/$tilde}" >> "$F/calls"
         local state; read -r state < "$F/state"
         case "$1" in
           print)
             if [ "$state" = unloading ]; then
               local polls; read -r polls < "$F/polls"; polls=$((polls + 1)); echo "$polls" > "$F/polls"
               if [ "\${STUCK:-}" != 1 ] && [ "$polls" -gt "\${UNLOAD_POLLS:-2}" ]; then echo gone > "$F/state"; return 113; fi
               state=loaded
             fi
             [ "$state" = loaded ] || return 113
             printf 'gui/N/x = {\\n\\tstate = %s\\n\\tminimum runtime = 30\\n' "\${RUNNING_STATE:-running}"
             [ "\${RUNNING_STATE:-running}" = running ] && printf '\\tpid = 4242\\n'
             printf '\\tlast exit code = 0\\n}\\n' ;;
           bootout) [ "$state" = gone ] && return 3; echo unloading > "$F/state" ;;
           bootstrap)
             if [ "$state" != gone ]; then echo "Bootstrap failed: 5: Input/output error" >&2; return 5; fi
             local refused; read -r refused < "$F/refused"
             if [ "$refused" -lt "\${REFUSE_LOADS:-0}" ]; then echo $((refused + 1)) > "$F/refused"; echo "Bootstrap failed: 5: Input/output error" >&2; return 5; fi
             echo loaded > "$F/state" ;;
         esac
       }
       ps() { echo "\${ETIME:-  05:00}"; }
       sleep() { :; }
       pgrep() { return 1; }
       pkill() { :; }
       sqlite3() { echo "\${LIVE_CALLS:-0}"; }
       UNLOAD_WAIT_S=2
       shift 2
       main "$@"`,
      // Not the script's own path: sourced under its own name it would run.
      "service-test",
      SCRIPT,
      fake,
      ...args.split(" "),
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: join(dir, "home"),
        EDMUND_SERVICE_REPO: repo,
        RUNNING_STATE: job.running === false ? "spawn scheduled" : "running",
        ETIME: job.etime ?? "  05:00",
        UNLOAD_POLLS: String(job.unloadPolls ?? 2),
        STUCK: job.stuck ? "1" : "",
        REFUSE_LOADS: String(job.refuseLoads ?? 0),
        LIVE_CALLS: String(job.liveCalls ?? 0),
        ...job.env,
      },
    },
  );
  const calls = readFileSync(join(fake, "calls"), "utf8")
    .trim()
    .split("\n")
    .filter((c) => c && !c.startsWith("print") && !c.startsWith("enable"));
  return {
    code: run.exitCode,
    calls,
    out: `${run.stdout.toString()}${run.stderr.toString()}`,
    ...{ state: readFileSync(join(fake, "state"), "utf8").trim(), home: join(dir, "home") },
  } as { code: number; calls: string[]; out: string };
}
const stateOf = (r: unknown) => (r as { state: string }).state;

describe("stop", () => {
  test("unloads the job and waits until it is gone", () => {
    const r = service("stop", { unloadPolls: 5 });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(["bootout gui/N/com.edmund-harness"]);
    expect(stateOf(r)).toBe("gone");
  });

  test("never by a signal to a job launchd keeps alive", () => {
    const script = readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"));
    expect(script.filter((l) => l.includes("launchctl kill")).length).toBe(0);
  });

  test("a job that will not go is a failure, said", () => {
    const r = service("stop", { stuck: true });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("still loaded");
  });

  test("a job that is not loaded has nothing to stop", () => {
    const r = service("dashboard stop", { state: "gone" });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
  });
});

describe("start", () => {
  test("loads a stopped job, once, and does not kick the start it just made", () => {
    const r = service("start", { state: "gone" });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      "bootout gui/N/com.edmund-harness",
      "bootstrap gui/N ~/Library/LaunchAgents/com.edmund-harness.plist",
    ]);
    expect(r.calls.some((c) => c.startsWith("kickstart"))).toBe(false);
    expect(stateOf(r)).toBe("loaded");
  });

  test("leaves a running job alone", () => {
    const r = service("start");
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain("already running");
  });

  test("a job launchd is holding back is loaded afresh, which starts it now", () => {
    const r = service("start", { running: false });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.split(" ")[0])).toEqual(["bootout", "bootstrap"]);
  });
});

describe("install", () => {
  test("waits for the old job to unload, loads the new one, and kicks nothing", () => {
    const r = service("install");
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.split(" ")[0])).toEqual(["bootout", "bootstrap"]);
    expect(stateOf(r)).toBe("loaded");
    const home = (r as unknown as { home: string }).home;
    const rendered = readFileSync(
      join(home, "Library/LaunchAgents/com.edmund-harness.plist"),
      "utf8",
    );
    expect(rendered).not.toContain("__HARNESS_ROOT__");
  });

  test("a load refused just after the unload is tried again", () => {
    const r = service("install", { refuseLoads: 2 });
    expect(r.code).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("bootstrap")).length).toBe(3);
    expect(stateOf(r)).toBe("loaded");
  });

  test("there is one bootstrap in the script, and no start is kicked after it", () => {
    const script = readFileSync(SCRIPT, "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"));
    expect(script.filter((l) => l.includes("launchctl bootstrap")).length).toBe(1);
    // In place, for a job old enough, and as the way back for one that will
    // not unload. Nowhere else.
    expect(script.filter((l) => l.includes("launchctl kickstart")).length).toBe(2);
  });
});

describe("restart", () => {
  test("a job up longer than its ThrottleInterval is restarted in place", () => {
    const r = service("restart", { etime: "01:02:03" });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(["kickstart -k gui/N/com.edmund-harness"]);
  });

  test("a job started seconds ago is unloaded and loaded: launchd would hold a kick for 30 s", () => {
    const r = service("restart", { etime: "  00:05" });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.split(" ")[0])).toEqual(["bootout", "bootstrap"]);
    expect(stateOf(r)).toBe("loaded");
  });

  test("so is one launchd is holding back after an exit", () => {
    const r = service("dashboard restart", { running: false });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      "bootout gui/N/com.edmund-harness.dashboard",
      "bootstrap gui/N ~/Library/LaunchAgents/com.edmund-harness.dashboard.plist",
    ]);
  });

  test("a job that is not loaded is loaded", () => {
    const r = service("kitchen-host restart", { state: "gone" });
    expect(r.code).toBe(0);
    expect(r.calls.map((c) => c.split(" ")[0])).toEqual(["bootstrap"]);
  });

  test("a young job that will not unload is restarted in place, never left unloaded", () => {
    const r = service("restart", { etime: "  00:05", stuck: true });
    expect(r.calls.at(-1)).toBe("kickstart -k gui/N/com.edmund-harness");
    expect(r.calls.some((c) => c.startsWith("bootstrap"))).toBe(false);
  });
});

describe("a call is not cut off", () => {
  for (const op of ["stop", "restart", "uninstall", "install"]) {
    test(`${op} waits for the call to end`, () => {
      const r = service(op, { liveCalls: 1 });
      expect(r.code).toBe(1);
      expect(r.out).toContain("on a call");
      expect(r.calls).toEqual([]);
      expect(stateOf(r)).toBe("loaded");
    });
  }

  test("unless it is forced", () => {
    const r = service("stop", { liveCalls: 1, env: { EDMUND_FORCE: "1" } });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual(["bootout gui/N/com.edmund-harness"]);
  });

  test("and only the daemon's own job is held back", () => {
    const r = service("dashboard stop", { liveCalls: 1 });
    expect(r.code).toBe(0);
  });

  test("starting a stopped daemon is not held back", () => {
    const r = service("start", { state: "gone", liveCalls: 1 });
    expect(r.code).toBe(0);
    expect(existsSync(SCRIPT)).toBe(true);
  });
});

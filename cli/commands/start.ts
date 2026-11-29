/**
 * `edmund start [--harness] [--dashboard] [--fishing] [--local]`
 *
 * Default behavior (no --local): load each launchd job that is not running,
 * all at once, and wait for each to be doing its job (the daemon's ready
 * file, the ports answering). A service already running is left alone. As it
 * boots, the daemon resumes the sub-agents the last stop or shutdown cut off.
 * With --local: uninstall the launchd job, then foreground the process so the
 * user can see stdout.
 */

import { spawn } from "node:child_process";
import type { Parsed } from "../args.ts";
import { hasFlag } from "../args.ts";
import * as ctl from "../services/launchctl.ts";
import type { Svc } from "../services/launchctl.ts";
import { runLifecycle, withKitchenHost } from "../services/lifecycle.ts";
import { REPO } from "../services/paths.ts";
import { preflight } from "../services/preflight.ts";
import { ensureRadarOmegaForService } from "../services/radaromega.ts";
import { isEverything, prettyName, resolveTargets } from "../services/target.ts";
import { color, fail, hr, info, print, section, warn } from "../ui.ts";

export async function startCommand(p: Parsed): Promise<void> {
  const targets = resolveTargets(p);
  const local = hasFlag(p, "local");
  if (local && targets.length > 1) {
    fail("--local requires --harness or --dashboard (one at a time)");
    process.exit(2);
  }
  if (!local) {
    await runLifecycle("start", withKitchenHost(targets, isEverything(p)));
    print("");
    return;
  }
  for (const svc of targets) {
    section(`start ${prettyName(svc)} ${color.yellow("[local]")}`);
    await startLocal(svc);
  }
}

async function startLocal(svc: Svc): Promise<void> {
  const st = ctl.svcState(svc);
  if (st.loaded) {
    warn(`uninstalling launchd job for ${prettyName(svc)} first.`);
    const u = ctl.uninstall(svc);
    if (!u.ok) {
      fail(u.out);
      process.exit(1);
    }
  }
  const strays = ctl.localPids(svc).filter((p) => p !== process.pid);
  if (strays.length > 0) {
    warn(`killing ${strays.length} local instance(s).`);
    ctl.killLocalPids(svc);
  }
  await preflight(svc);
  await ensureRadarOmegaForService(svc);
  info("foreground start — Ctrl-C to stop. Launchd will NOT auto-restart.");
  hr();
  // The fishing service is a uv-managed Python server in another repo; run its
  // launchd wrapper directly. The rest are bun entrypoints in this repo.
  // Inherit stdio so the user sees logs live.
  const child =
    svc === "fishing"
      ? spawn("/bin/bash", [`${REPO}/scripts/launchd/run-fishing.sh`], { stdio: "inherit" })
      : spawn(
          "/opt/homebrew/bin/bun",
          ["run", svc === "harness" ? "src/main.ts" : "dashboard/server/main.ts"],
          { cwd: REPO, stdio: "inherit" },
        );
  await new Promise<void>((resolve) => {
    child.on("exit", (code) => {
      print("");
      info(`${prettyName(svc)} exited with code ${code}`);
      resolve();
    });
  });
}

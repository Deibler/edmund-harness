/**
 * `edmund restart [--harness] [--dashboard] [--fishing]`
 *
 * Restarts every target at once and waits for each to be doing its job
 * again: the daemon's ready file, the dashboard's and the fishing API's
 * ports. A service that is not loaded is started.
 *
 * The daemon is not restarted into a start that would be refused
 * (src/util/daemon-restart.ts). Sub-agents are not touched: their runners
 * are detached and carry on through a restart of the daemon.
 *
 * Until 2026-11-29 the services went one after another, and a restart within
 * 30 s of a service's last start waited out launchd's ThrottleInterval with
 * the service down and nothing on the screen (scripts/launchd/service.sh).
 */

import type { Parsed } from "../args.ts";
import { runLifecycle, withKitchenHost } from "../services/lifecycle.ts";
import { isEverything, resolveTargets } from "../services/target.ts";
import { print } from "../ui.ts";

export async function restartCommand(p: Parsed): Promise<void> {
  await runLifecycle("restart", withKitchenHost(resolveTargets(p), isEverything(p)));
  print("");
}

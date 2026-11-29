/**
 * `edmund stop [--harness] [--dashboard] [--fishing]`
 *
 * Stops the services and leaves them stopped: each launchd job is unloaded,
 * and this waits until its process is gone. They stay down until `edmund
 * start`, or until the next login, when launchd loads them again; `edmund
 * kill` removes the jobs so that a login does not.
 *
 * Until 2026-11-29 this sent SIGTERM to a job launchd keeps alive, and the
 * service was running again before the command returned.
 */

import type { Parsed } from "../args.ts";
import { otherLoadedAgents } from "../services/launchctl.ts";
import { runLifecycle, withKitchenHost } from "../services/lifecycle.ts";
import { isEverything, resolveTargets } from "../services/target.ts";
import { color, print } from "../ui.ts";

export async function stopCommand(p: Parsed): Promise<void> {
  const units = withKitchenHost(resolveTargets(p), isEverything(p));
  const reports = await runLifecycle("stop", units);
  if (reports.some((r) => r.outcome === "fail")) return;
  print(
    color.dim(
      "  Stopped until  edmund start  (or the next login).  edmund kill  keeps them off across a login.",
    ),
  );
  const others = isEverything(p) ? otherLoadedAgents(units) : [];
  if (others.length > 0) {
    print(
      color.dim(
        `  Left running, not part of stop: ${others.map((l) => l.replace("com.edmund-harness.", "")).join(", ")}.`,
      ),
    );
  }
  print("");
}

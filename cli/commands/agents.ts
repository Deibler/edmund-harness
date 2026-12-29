/**
 * `edmund agents list [--status <state>] [--session <key>]`: everything running
 * in the background, sub-agents and tool jobs.
 * `edmund agents cancel <id>`
 */

import { cancelAgent } from "../../src/agents/spawn.ts";
import { AgentStore } from "../../src/agents/store.ts";
import { BgJobStore } from "../../src/background/store.ts";
import { type WorkState, listWork, workTotals } from "../../src/background/work.ts";
import { loadConfig } from "../../src/config/config.ts";
import type { Parsed } from "../args.ts";
import { getString } from "../args.ts";
import { color, fail, info, ok, print, section, table } from "../ui.ts";

const STATE_COLOR: Record<WorkState, (s: string) => string> = {
  waiting: color.dim,
  running: color.cyan,
  done: color.green,
  failed: color.red,
  canceled: color.yellow,
};

function rel(ms: number | null): string {
  if (!ms) return color.dim("—");
  const d = Date.now() - ms;
  if (d < 60_000) return `${Math.round(d / 1000)}s`;
  if (d < 3_600_000) return `${Math.round(d / 60_000)}m`;
  return `${Math.round(d / 3_600_000)}h`;
}

export async function agentsCommand(p: Parsed): Promise<void> {
  const sub = p.positional[0] ?? "list";
  const cfg = loadConfig();
  const store = new AgentStore(cfg.paths.data_dir);

  if (sub === "list" || sub === "ls") {
    const state = getString(p, "status") as WorkState | undefined;
    const sessionKey = getString(p, "session");
    const stores = { agents: store, jobs: new BgJobStore(cfg.paths.data_dir) };
    const items = listWork(stores, { state, within: sessionKey, limit: 50 });
    section(`background work${state ? ` · ${state}` : ""}${sessionKey ? ` · ${sessionKey}` : ""}`);
    if (items.length === 0) {
      info("none.");
      return;
    }
    const data = items.map((w) => [
      color.dim(w.id.slice(0, 22)),
      STATE_COLOR[w.state](w.state),
      color.dim(w.kind === "tool" ? "tool job" : (w.role ?? "agent")),
      `${rel(w.startedAt)} ago`,
      w.finishedAt ? `${rel(w.finishedAt)} ago` : color.dim("—"),
      truncate(w.what, 60),
    ]);
    table(["id", "state", "kind", "started", "finished", "what"], data);
    print("");
    const now = workTotals(listWork(stores, { active: true, limit: 500 }));
    info(
      `${now.running} running, ${now.waiting} waiting (at most ${cfg.claude.agent_max_running} agents run at once)`,
    );
    return;
  }

  if (sub === "cancel") {
    const id = p.positional[1];
    if (!id) {
      fail("missing agent id");
      process.exit(2);
    }
    const agent = store.get(id);
    if (!agent) {
      fail("no such agent");
      process.exit(1);
    }
    if (!cancelAgent(store, id, "canceled by the operator")) {
      info(`${id} is ${store.get(id)?.status}; nothing to cancel`);
      return;
    }
    ok(`canceled ${id}`);
    return;
  }

  fail(`unknown agents subcommand: ${sub}`);
  info("usage: edmund agents [list | cancel <id>]");
  process.exit(2);
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

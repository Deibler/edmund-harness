/**
 * Everything running in the background, and the jobs helpers work on:
 *
 * `edmund agents list [--status <state>] [--session <key>]`
 * `edmund agents channel <job> [--helper <name>] [--kind <kind>] [--follow]`
 * `edmund agents post <job> <text>`
 * `edmund agents stop <job | helper>`
 * `edmund agents links <session> [on | off]`
 */

import { JobStore } from "../../src/agents/job-store.ts";
import type { PostKind } from "../../src/agents/job-types.ts";
import { AgentStore } from "../../src/agents/store.ts";
import { BgJobStore } from "../../src/background/store.ts";
import { type WorkState, listWork, workTotals } from "../../src/background/work.ts";
import { loadConfig } from "../../src/config/config.ts";
import type { Parsed } from "../args.ts";
import { getString, hasFlag } from "../args.ts";
import { color, fail, info, ok, print, section, table } from "../ui.ts";
import {
  type Said,
  linksAsOperator,
  postAsOperator,
  readChannel,
  stopAsOperator,
} from "./job-channel.ts";

const USAGE = [
  "usage: edmund agents list [--status waiting|running|done|failed|canceled] [--session <key>]",
  "       edmund agents channel <job> [--helper <name>] [--kind <kind>] [--follow]",
  '       edmund agents post <job> "<text>"',
  "       edmund agents stop <job | helper>",
  "       edmund agents links <session> [on | off]    # links to follow a job by",
];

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
  const [sub = "list", id, ...rest] = p.positional;
  const cfg = loadConfig();
  const store = new AgentStore(cfg.paths.data_dir);
  const jobs = new JobStore(store);

  if (sub === "list" || sub === "ls") return list(p, store, cfg);
  if (!id && ["channel", "post", "stop"].includes(sub)) {
    fail(`missing the ${sub === "stop" ? "job or helper" : "job"}; edmund agents list shows them`);
    process.exit(2);
  }
  if (sub === "channel") {
    const filter = {
      helper: getString(p, "helper"),
      kind: getString(p, "kind") as PostKind | undefined,
    };
    const first = readChannel(jobs, id!, filter);
    if (!first.ok) return answer(first);
    print(first.text);
    if (!hasFlag(p, "follow", "f")) return;
    let after = first.upTo;
    while (!jobs.get(id!)?.endedAt) {
      await Bun.sleep(1_000);
      const more = readChannel(jobs, id!, { ...filter, after });
      if (more.text) print(more.text);
      after = more.upTo;
    }
    return;
  }
  if (sub === "post") return answer(postAsOperator(jobs, id!, rest.join(" ")));
  if (sub === "stop") return answer(stopAsOperator(jobs, id!));
  if (sub === "links" && id) return answer(linksAsOperator(jobs, id, rest[0]));

  fail(`unknown agents subcommand: ${sub}`);
  for (const line of USAGE) info(line);
  process.exit(2);
}

function answer(said: Said): void {
  if (!said.ok) {
    fail(said.text);
    process.exit(1);
  }
  ok(said.text);
}

function list(p: Parsed, store: AgentStore, cfg: ReturnType<typeof loadConfig>): void {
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
    color.dim(w.teamId ?? w.id.slice(0, 25)),
    STATE_COLOR[w.state](w.state),
    color.dim(w.kind === "tool" ? "tool job" : (w.name ?? "helper")),
    `${rel(w.startedAt)} ago`,
    w.finishedAt ? `${rel(w.finishedAt)} ago` : color.dim("—"),
    truncate(w.what, 60),
  ]);
  table(["job", "state", "who", "started", "finished", "what"], data);
  print("");
  const now = workTotals(listWork(stores, { active: true, limit: 500 }));
  info(
    `${now.running} running, ${now.waiting} waiting (at most ${cfg.claude.agent_max_running} helpers run at once)`,
  );
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

/**
 * How many sub-agents run at once, and which starts next.
 *
 * Nothing limited it until 2026-12-29: one conversation had 25 running
 * together on the 27th, 120 in the day, and the operator's standing answer
 * (eight, the rest in line) lived in a note the model had to remember. The
 * limit is `[claude].agent_max_running`. One past it is on record at once and
 * waits its turn: the tools show it as waiting, it can be canceled, and it
 * wakes its conversation when it is done like any other.
 *
 * Only the daemon starts one that waited (background/sweep.ts). A finished
 * agent's runner could, but it runs with its own conversation's settings, and
 * the next in line may belong to someone else.
 *
 * What counts is an agent on the model. An engine (Grok, a CLI on another
 * subscription) has a limit of its own (agents/handoff.ts).
 */
import type { AgentStore } from "./store.ts";
import { type Agent, MODEL_ENGINE } from "./types.ts";

export const DEFAULT_MAX_RUNNING = 8;

/** From the launch environment (model/mcp-config.ts `toolEnv`). */
export function maxRunningFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.EDMUND_AGENT_MAX_RUNNING);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_RUNNING;
}

export function isWaiting(agent: Pick<Agent, "status" | "queuedAt">): boolean {
  return agent.status === "pending" && agent.queuedAt !== null;
}

/** Whether an agent starting now has a place. Ask inside `store.immediate`. */
export function hasRoom(store: Pick<AgentStore, "countRunning">, max: number): boolean {
  return store.countRunning(MODEL_ENGINE) < max;
}

/**
 * Take the next agents in line off it, as many as there is room for, and
 * return them for the caller to start. The conversation with the fewest
 * running goes first, then whoever has waited longest, so that one with
 * twenty in line does not hold up another's only one.
 */
export function takeNextInLine(store: AgentStore, max: number, now = Date.now()): Agent[] {
  return store.immediate(() => {
    const taken: Agent[] = [];
    const running = store.listActive().filter((a) => a.engine === MODEL_ENGINE);
    const line = running.filter(isWaiting).sort((a, b) => a.queuedAt! - b.queuedAt!);
    const busy = new Map<string, number>();
    let count = 0;
    for (const a of running) {
      if (isWaiting(a)) continue;
      count++;
      busy.set(a.parentSessionKey, (busy.get(a.parentSessionKey) ?? 0) + 1);
    }
    while (count < max && line.length > 0) {
      let next = 0;
      for (let i = 1; i < line.length; i++) {
        const theirs = busy.get(line[i]!.parentSessionKey) ?? 0;
        if (theirs < (busy.get(line[next]!.parentSessionKey) ?? 0)) next = i;
      }
      const [agent] = line.splice(next, 1);
      // One that waits for a trigger as well does not leave the line.
      const started = store.leaveLine(agent!.id, now);
      if (!started) continue;
      count++;
      busy.set(started.parentSessionKey, (busy.get(started.parentSessionKey) ?? 0) + 1);
      taken.push(started);
    }
    return taken;
  });
}

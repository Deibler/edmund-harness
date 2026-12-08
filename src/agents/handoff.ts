/**
 * An agent that a schedule or a trigger starts in place of a turn of its
 * conversation (cron/types.ts CronJob.agent, triggers/store.ts
 * DataTrigger.agent).
 *
 * The event's text is the agent's task. The agent works in the
 * conversation's folder, and its finished result wakes the conversation the
 * way any agent's does (spawn.ts notifyParent), so the person hears of it
 * once, from the conversation, with the work already done.
 *
 * The engine is stored by name, and so is everything it was given (the brief
 * was written when the schedule was set, while the skills could be read). A
 * schedule written for an engine that has since been removed or switched off
 * does not break anything: dispatch says why it could not start, and the
 * scheduler hands the event to the conversation instead.
 */

import type { Config } from "../config/config.ts";
import { loadEngine } from "../integrations/engines.ts";
import { toolEnv } from "../model/mcp-config.ts";
import { sandboxDir } from "../persona/sandbox.ts";
import type { AgentHandoff } from "../util/agent-handoff.ts";
import { type LaunchEnvFor, spawnAgent } from "./spawn.ts";
import { AgentStore } from "./store.ts";
import { type Agent, MODEL_ENGINE } from "./types.ts";

/** Why `engine` cannot take another agent right now, or null when it can. */
export async function engineRefusal(
  config: Config,
  store: AgentStore,
  engine: string,
): Promise<string | null> {
  if (engine === MODEL_ENGINE) return null;
  const contract = await loadEngine(engine, config);
  if (!contract) {
    return `the ${engine} engine is not available (its integration is not installed, or is switched off)`;
  }
  const problem = contract.problem(config);
  if (problem) return problem;
  const max = contract.maxConcurrent(config);
  const running = store.listActive().filter((a) => a.engine === engine).length;
  if (running >= max) {
    return `${running} ${engine} agents are already running, the most allowed at once (${max})`;
  }
  return null;
}

/** The text a model agent starts from: it reads skills itself, so its brief
 *  (which names them) goes with the task. An engine's brief is its rules. */
export function handoffTask(handoff: AgentHandoff, task: string): string {
  return handoff.engine === MODEL_ENGINE && handoff.brief ? `${task}\n\n${handoff.brief}` : task;
}

const stores = new Map<string, AgentStore>();
/** One store per data dir for the daemon's life: a launched runner's
 *  error and exit handlers write to it after dispatch returns. */
function storeFor(dataDir: string): AgentStore {
  let store = stores.get(dataDir);
  if (!store) {
    store = new AgentStore(dataDir);
    stores.set(dataDir, store);
  }
  return store;
}

export type DispatchResult = { ok: true; agent: Agent } | { ok: false; why: string };

/**
 * Start the agent a schedule or trigger names, for its conversation. Never
 * throws: a refusal or a failure to launch comes back as `why`, for the
 * caller to hand the event to the conversation instead.
 */
export async function dispatchHandoff(args: {
  config: Config;
  sessionKey: string;
  handoff: AgentHandoff;
  task: string;
  role?: string;
  /** Tests pass their own; the daemon's agents start from the tool env. */
  store?: AgentStore;
  launchEnv?: LaunchEnvFor;
}): Promise<DispatchResult> {
  const dataDir = args.config.paths.data_dir;
  const store = args.store ?? storeFor(dataDir);
  try {
    const refusal = await engineRefusal(args.config, store, args.handoff.engine);
    if (refusal) return { ok: false, why: refusal };
    const agent = spawnAgent(
      store,
      dataDir,
      sandboxDir(args.sessionKey),
      {
        parentSessionKey: args.sessionKey,
        task: handoffTask(args.handoff, args.task),
        role: args.role,
        engine: args.handoff.engine,
        brief: args.handoff.engine === MODEL_ENGINE ? undefined : args.handoff.brief,
      },
      undefined,
      args.launchEnv ?? ((key, sandbox) => toolEnv(args.config, key, sandbox)),
    );
    return { ok: true, agent };
  } catch (err) {
    return { ok: false, why: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Sub-agent engines provided by integrations.
 *
 * An agent runs on the configured agent model unless its row names an engine
 * (types.ts AgentEngine). Any other engine is an integration whose manifest
 * declares `agent_engine`; its name is the integration's name. Core never
 * imports the package: the module is resolved through the registry, so a
 * harness without it compiles and runs, and simply has one engine fewer.
 */

import type { Config } from "../config/config.ts";
import type { AgentEngineContract } from "./contracts.ts";
import { activeIntegration } from "./host.ts";
import { integrationExport } from "./optional.ts";
import { getRegistry } from "./registry.ts";

export type EngineInfo = { name: string; description: string };

/** Every engine an installed, enabled integration provides here. */
export function availableEngines(config: Config): EngineInfo[] {
  return getRegistry()
    .all()
    .filter(
      (entry) => entry.manifest.agent_engine && activeIntegration(entry.manifest.name, config),
    )
    .map((entry) => ({
      name: entry.manifest.name,
      description: entry.manifest.agent_engine?.description ?? "",
    }));
}

/**
 * The engine named, or null when no active integration provides it: removed,
 * disabled here, switched off in its config section, or not an engine.
 */
export async function loadEngine(
  name: string,
  config: Config,
): Promise<AgentEngineContract | null> {
  const entry = activeIntegration(name, config);
  const spec = entry?.manifest.agent_engine;
  if (!spec) return null;
  return integrationExport<AgentEngineContract>(name, spec.file, spec.export_name);
}

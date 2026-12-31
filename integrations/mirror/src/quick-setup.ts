/** Puts the quick voice's model and memory together from the config. */
import { join, resolve } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { integrationExport } from "../../../src/integrations/optional.ts";
import { embedQuery, makeProvider } from "../../../src/memory/embed-provider.ts";
import { PERSONA_DIR } from "../../../src/model/persona.ts";
import { mirrorConfig } from "../config.ts";
import { FallbackQuickModel } from "./quick-fallback.ts";
import { type LocalEmbed, type OpenPlans, QuickMemory } from "./quick-memory.ts";
import type { QuickModel, QuickToolAccess } from "./quick-model.ts";
import { OpencodeQuickModel, findOpencode } from "./quick-opencode.ts";

/** The OpenRouter model with `backup` behind it, or `backup` alone. */
export function quickModel(
  config: Config,
  prompt: string,
  tools: QuickToolAccess,
  backup: QuickModel,
): QuickModel {
  const model = mirrorConfig(config).quick_openrouter_model;
  const key = config.keys.openrouter;
  if (!model) return backup;
  if (!key || !findOpencode()) {
    console.warn(`[mirror] quick: ${key ? "opencode is not installed" : "no OpenRouter key"}`);
    return backup;
  }
  return new FallbackQuickModel(new OpencodeQuickModel({ key, prompt, tools, model }), backup);
}

/** Embeddings made on this machine, or none: a hosted one would send the lines out. */
export function localEmbed(config: Config): LocalEmbed | null {
  const recall = config.memory_recall;
  if (recall.provider !== "transformers" && recall.provider !== "ollama") return null;
  const provider = makeProvider({
    provider: recall.provider,
    model: recall.model,
    dim: recall.dim,
    ollamaEndpoint: recall.ollama_endpoint,
    openaiKey: "",
  });
  return async (texts) => (await embedQuery(provider, texts)).vectors;
}

export async function quickMemory(config: Config, personaDir = PERSONA_DIR): Promise<QuickMemory> {
  const dataDir = resolve(config.paths.data_dir);
  return new QuickMemory(
    {
      personaDir,
      dataDir,
      kitchenDir: (config.kitchen as { dir?: string } | undefined)?.dir || join(dataDir, "kitchen"),
      kitchenAccount: mirrorConfig(config).quick_kitchen_account,
      openPlans: await integrationExport<OpenPlans>("kitchen", "src/store.ts", "openPlans"),
    },
    localEmbed(config),
  );
}

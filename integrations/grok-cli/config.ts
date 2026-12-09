/**
 * `[grok_cli]` configuration for the Grok CLI integration.
 *
 * The schema lives with the package; core keeps the raw table opaque. There
 * are no secrets here: the CLI signs in with its own login (`grok login`,
 * kept in ~/.grok), so nothing in config.toml carries a key for it.
 */

import { z } from "zod";
import { defineSection } from "../../src/integrations/section.ts";

export const Schema = z
  .object({
    /** Master switch. False = no tools, and no agent engine. */
    enabled: z.boolean().default(true),
    /** The `grok` executable. Default: the first one installed on PATH or in ~/.local/bin. */
    bin: z.string().optional(),
    /** Model for every run (`grok models` lists them). Default: the CLI's own. */
    model: z.string().optional(),
    /** Grok agents running at once. The subscription has its own rate limits. */
    max_concurrent: z.number().int().min(1).max(10).default(3),
    /** Turns one agent run may take before the CLI stops it. */
    max_turns: z.number().int().min(1).max(500).default(80),
    /** How long grok_ask waits for an answer before it stops Grok. */
    ask_timeout_s: z.number().int().min(10).max(600).default(150),
    /** Turns one ask may take (reading files, searching). */
    ask_max_turns: z.number().int().min(1).max(100).default(15),
  })
  .prefault({});

export type GrokCliConfig = z.infer<typeof Schema>;

export const grokCliConfig = defineSection("grok_cli", Schema);

/**
 * What a schedule or a trigger keeps to start an agent in place of a turn of
 * its conversation (agents/handoff.ts). Kept here, with nothing but zod, so
 * the cron and trigger stores, which sit below the agent runtime, can read
 * and write it without loading it.
 */

import { z } from "zod";

export const AgentHandoffSchema = z.object({
  /** MODEL_ENGINE, or the name of the integration whose engine runs it. */
  engine: z.string().min(1),
  /** Standing instructions for the agent (spawn.ts agentBriefPath). */
  brief: z.string().optional(),
});

export type AgentHandoff = z.infer<typeof AgentHandoffSchema>;

/** A stored handoff, or null for none or one that cannot be read. */
export function parseHandoff(raw: string | null | undefined): AgentHandoff | null {
  if (!raw) return null;
  try {
    const parsed = AgentHandoffSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

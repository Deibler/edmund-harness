/**
 * The `agent` option of schedule_reminder, update_reminder and set_trigger:
 * when the job or trigger fires, an agent does the work in place of a turn
 * of the conversation (agents/handoff.ts), and the conversation is woken
 * with its finished result.
 *
 * Everything the agent will be given is settled here, while the person's
 * session is present: which engine (checked against the engines installed
 * now), and the skill playbooks, read through the same gates as read_skill.
 * At fire time there is nothing left to read.
 */

import { z } from "zod";
import { MODEL_ENGINE } from "../../agents/types.ts";
import type { Config } from "../../config/config.ts";
import { availableEngines, loadEngine } from "../../integrations/engines.ts";
import type { AgentHandoff } from "../../util/agent-handoff.ts";
import type { ToolContext } from "../context.ts";
import { loadSkill } from "./skills.ts";

/** The most skills one handoff carries; each is a whole SKILL.md. */
const MAX_SKILLS = 6;

/** The option's schema, naming the engines installed here. */
export function agentOption(config: Config | undefined) {
  // A context built without a config (a test's) offers the model engine only.
  const engines = config ? availableEngines(config) : [];
  const names = [
    `"${MODEL_ENGINE}" (a helper like the ones start_job starts)`,
    ...engines.map((e) => `"${e.name}"${e.description ? ` (${e.description})` : ""}`),
  ];
  return z
    .object({
      engine: z
        .string()
        .min(1)
        .describe(`What runs it: ${names.join(", or ")}.`),
      skills: z
        .array(z.string().min(1))
        .max(MAX_SKILLS)
        .optional()
        .describe("Skills to give it (names from list_skills); their playbooks go with the task."),
    })
    .strict()
    .optional()
    .describe(
      "Start an agent when this fires instead of waking you with it. The text it fires with is the agent's task, it works in this chat's folder, and you are woken with its finished result to deliver. For work that needs no conversation: make the image, research and write the digest, check and summarize.",
    );
}

export type AgentOption = { engine: string; skills?: string[] };

export type PreparedHandoff =
  | { ok: true; handoff: AgentHandoff }
  | { ok: false; reply: string; isError: boolean };

/** Check the engine and read the skills; refuse with a reason the model can act on. */
export async function prepareHandoff(
  ctx: ToolContext,
  option: AgentOption,
): Promise<PreparedHandoff> {
  // A guest's tool loadout is decided by its tier, which a job started by the
  // daemon would not carry.
  if (ctx.guestTier) {
    return { ok: false, reply: "scheduled agents are not available in this chat", isError: true };
  }
  const skills: Array<{ name: string; dir: string; body: string }> = [];
  for (const name of option.skills ?? []) {
    const loaded = loadSkill(ctx, name);
    if (!loaded.ok) return { ok: false, reply: loaded.reply, isError: loaded.isError };
    skills.push(loaded);
  }

  if (option.engine === MODEL_ENGINE) {
    const brief =
      skills.length > 0
        ? `Before you start, read these skills with read_skill and follow them where they apply: ${skills.map((s) => s.name).join(", ")}.`
        : undefined;
    return { ok: true, handoff: { engine: MODEL_ENGINE, ...(brief ? { brief } : {}) } };
  }

  const engine = await loadEngine(option.engine, ctx.config);
  if (!engine) {
    const installed = availableEngines(ctx.config).map((e) => e.name);
    return {
      ok: false,
      reply: `no agent engine named "${option.engine}" is available here. Use "${MODEL_ENGINE}"${installed.length > 0 ? ` or one of: ${installed.join(", ")}` : ""}.`,
      isError: true,
    };
  }
  const problem = engine.problem(ctx.config);
  if (problem) return { ok: false, reply: `${option.engine} can't run: ${problem}`, isError: true };
  return {
    ok: true,
    handoff: {
      engine: option.engine,
      brief: engine.brief({ workspace: ctx.sandboxPath, skills, referenceImages: [] }),
    },
  };
}

/** One line for a confirmation or a listing. */
export function describeHandoff(handoff: AgentHandoff | null | undefined): string | null {
  return handoff ? `runs as a ${handoff.engine} agent; you get its result` : null;
}

/**
 * Grok CLI tools: hand Grok a task as an agent, talk to an agent while it
 * works or after it finishes, and ask Grok directly.
 *
 *   grok_agent   start a Grok agent in this conversation's folder, with the
 *                skills and reference images it needs. Edmund is woken with
 *                its report and the files it made.
 *   grok_message tell a running Grok agent something (more context, a
 *                correction, a nudge), or give a finished one its next
 *                direction in the same conversation.
 *   grok_ask     a question and its answer, inside this turn: advice, a
 *                second opinion, or a talk about a finished agent's work.
 *   grok_progress what a Grok agent has done so far, in plain words, and
 *                the images it has made, so the person can be told.
 *
 * A Grok agent is an ordinary helper (engine "grok-cli") on a job of its own,
 * so read_job and stop_job work on it unchanged.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { engineRefusal } from "../../src/agents/handoff.ts";
import { JobStore } from "../../src/agents/job-store.ts";
import { agentBriefPath, ownEnv, spawnAgent } from "../../src/agents/spawn.ts";
import { AgentStore } from "../../src/agents/store.ts";
import { TaskTitle } from "../../src/agents/title.ts";
import type { Agent } from "../../src/agents/types.ts";
import type { ToolContext } from "../../src/mcp/context.ts";
import { loadSkill } from "../../src/mcp/tools/skills.ts";
import type { ToolDef, ToolResult } from "../../src/mcp/tools/types.ts";
import { isWithin, threadOf } from "../../src/sessions/key.ts";
import { grokCliConfig } from "./config.ts";
import { askRules, runAsk } from "./src/ask.ts";
import { grokBrief, grokEnv, grokExecutable } from "./src/cli.ts";
import { progressReport, readSteps } from "./src/progress.ts";
import { ownsThread, rememberThread } from "./src/threads.ts";

/** The engine's name: this integration's name (manifest.yaml). */
export const ENGINE = "grok-cli";

const MAX_SKILLS = 6;
const MAX_FILES = 8;

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: body }],
  ...(isError ? { isError: true } : {}),
});

const AgentInput = z
  .object({
    task: z
      .string()
      .min(1)
      .describe(
        "The whole job, as you would brief a capable colleague who has not seen this conversation: what to make or find, for whom, the constraints, what done looks like. Grok cannot see the chat.",
      ),
    title: TaskTitle,
    skills: z
      .array(z.string().min(1))
      .max(MAX_SKILLS)
      .optional()
      .describe(
        "Skills to tie to the task (names from list_skills, e.g. generation, iterative-design). Their playbooks go in Grok's brief.",
      ),
    reference_images: z
      .array(z.string().min(1))
      .max(MAX_FILES)
      .optional()
      .describe(
        "Images Grok should work from or edit: paths in this chat's folder (received-images/... or absolute). Look before you pass them.",
      ),
  })
  .strict();

const ProgressInput = z
  .object({
    agent_id: z.string().min(1).describe("The Grok agent, from grok_agent."),
  })
  .strict();

const MessageInput = z
  .object({
    agent_id: z.string().min(1).describe("The Grok agent, from grok_agent."),
    message: z
      .string()
      .min(1)
      .describe(
        "What to tell it: more context, a correction, a change of direction, an answer to its question.",
      ),
    interrupt: z
      .boolean()
      .default(false)
      .describe(
        "Running agent only: stop its current step to hear this now, instead of when the step ends. For a correction that makes the current work wrong.",
      ),
  })
  .strict();

const AskInput = z
  .object({
    message: z.string().min(1).describe("What you want to ask or tell Grok."),
    thread: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Carry on an earlier exchange: the thread a grok_ask returned, or a finished Grok agent's id to talk over its work with it.",
      ),
    files: z
      .array(z.string().min(1))
      .max(MAX_FILES)
      .optional()
      .describe("Files in this chat's folder for Grok to read (paths in the folder, or absolute)."),
  })
  .strict();

/** Paths as given, resolved against the conversation's folder; the missing ones named. */
function resolveFiles(
  ctx: ToolContext,
  paths: readonly string[],
): { ok: true; files: string[] } | { ok: false; why: string } {
  const files: string[] = [];
  for (const raw of paths) {
    const path = isAbsolute(raw) ? raw : resolve(ctx.sandboxPath, raw);
    try {
      if (!statSync(path).isFile()) return { ok: false, why: `${raw} is not a file` };
    } catch {
      return { ok: false, why: `${raw} does not exist` };
    }
    files.push(path);
  }
  return { ok: true, files };
}

export function grokCliTools(ctx: ToolContext): ToolDef[] {
  const cfg = grokCliConfig(ctx.config);
  if (!cfg.enabled) return [];

  let store: AgentStore | null = null;
  const agents = () => {
    store ??= new AgentStore(ctx.dataDir);
    return store;
  };

  /** A Grok agent of this conversation, or why not. */
  const ownAgent = (id: string): { ok: true; agent: Agent } | { ok: false; why: string } => {
    const agent = agents().get(id);
    if (!agent || !isWithin(agent.parentSessionKey, threadOf(ctx))) {
      return { ok: false, why: `no agent ${id} in this conversation` };
    }
    if (agent.engine !== ENGINE) {
      return {
        ok: false,
        why: `${id} is not a Grok agent: read_job and post_to_job work on it, the grok_ tools do not.`,
      };
    }
    return { ok: true, agent };
  };

  const started = (agent: Agent, what: string) =>
    text(
      [
        `${what} ${agent.id} (job ${agent.teamId})`,
        `result file: ${agent.resultPath}`,
        "",
        `It works in this chat's folder. Tell the person now, in a line, that Grok is on it (an image takes a minute or two): never leave them waiting in silence. Then end your turn. Do NOT poll: you are woken with its report and any files it made when it finishes. When they ask how it is going: grok_progress("${agent.id}"). To add context or correct it meanwhile: grok_message("${agent.id}", ...).`,
      ].join("\n"),
    );

  return [
    {
      name: "grok_agent",
      description:
        "Hand a task to a Grok agent (Grok Build, on the owner's Grok subscription): it works in this chat's folder with its own tools, and you are woken with its report and the files it made, already in this chat's folder. Your first choice for generating or editing images and video (it costs no OpenRouter credit), and good for research, drafting, code and any long job. Tie skills to it for the playbook: tied to generation it is a media run (image and video tools, reading and web search, nothing that writes files); otherwise it reads, writes and runs code locked to this chat's folder and cannot generate media. Talk to it while it works or after with grok_message.",
      inputSchema: AgentInput,
      handler: async (args) => {
        const refusal = await engineRefusal(ctx.config, agents(), ENGINE);
        if (refusal) return text(`Grok can't take this right now: ${refusal}.`, true);

        const skills: Array<{ name: string; dir: string; body: string }> = [];
        for (const name of args.skills ?? []) {
          const loaded = loadSkill(ctx, name);
          if (!loaded.ok) return text(loaded.reply, loaded.isError);
          skills.push(loaded);
        }
        const refs = resolveFiles(ctx, args.reference_images ?? []);
        if (!refs.ok) return text(`reference_images: ${refs.why}`, true);

        const agent = spawnAgent(
          agents(),
          ctx.dataDir,
          ctx.sandboxPath,
          {
            parentSessionKey: threadOf(ctx),
            task: args.task,
            title: args.title,
            name: "Grok",
            role: "grok",
            engine: ENGINE,
            brief: grokBrief({ workspace: ctx.sandboxPath, skills, referenceImages: refs.files }),
          },
          ownEnv,
        );
        return started(agent, "started Grok agent");
      },
    },
    {
      name: "grok_progress",
      description:
        "How a Grok agent is getting on, in plain words: how long it has been working, its latest steps (reading the photo, editing the image, running a command) and any images it has already made, which you can look at and send before it finishes. Use it whenever the person asks how it is going, or before you tell them anything about a running Grok job.",
      inputSchema: ProgressInput,
      handler: async (args) => {
        const own = ownAgent(args.agent_id);
        if (!own.ok) return text(own.why, true);
        const agent = own.agent;
        return text(
          progressReport({
            id: agent.id,
            status: agent.status,
            startedAt: agent.resumedAt ?? agent.spawnedAt,
            finishedAt: agent.finishedAt ?? null,
            steps: readSteps(agent.sandboxPath),
            now: Date.now(),
          }),
        );
      },
    },
    {
      name: "grok_message",
      description:
        "Talk to a Grok agent from this chat. While it runs: give it more context, correct it or nudge it; it hears you when its current step ends (interrupt: true to stop the step now). After it finishes: give it its next direction (revise the image, go deeper, fix what it got wrong); it carries on in the same conversation, remembering everything it did, as a new agent you are woken for the same way.",
      inputSchema: MessageInput,
      handler: async (args) => {
        const own = ownAgent(args.agent_id);
        if (!own.ok) return text(own.why, true);
        const agent = own.agent;

        if (agent.status === "pending" || agent.status === "running") {
          new JobStore(agents()).post({
            jobId: agent.teamId ?? "",
            author: "edmund",
            kind: "message",
            body: { text: args.message },
            to: agent.id,
            urgent: args.interrupt,
          });
          return text(
            args.interrupt
              ? `Interrupting ${agent.id}: it stops its current step within a few seconds and hears this next.`
              : `Queued for ${agent.id}: it hears this when its current step ends. You are still woken once, when it finishes.`,
          );
        }

        if (!agent.cliSessionId) {
          return text(
            `${agent.id} ended (${agent.status}) before its conversation began, so there is nothing to carry on. Start a new grok_agent with the whole task.`,
            true,
          );
        }
        const carrying = agents()
          .listActive()
          .find((a) => a.cliSessionId === agent.cliSessionId);
        if (carrying) {
          return text(
            `${carrying.id} is already carrying on that conversation. Message it instead: grok_message("${carrying.id}", ...).`,
            true,
          );
        }
        const refusal = await engineRefusal(ctx.config, agents(), ENGINE);
        if (refusal) return text(`Grok can't take this right now: ${refusal}.`, true);

        let brief: string;
        try {
          brief = readFileSync(agentBriefPath(agent.sandboxPath), "utf8");
        } catch {
          brief = grokBrief({ workspace: ctx.sandboxPath, skills: [], referenceImages: [] });
        }
        const next = spawnAgent(
          agents(),
          ctx.dataDir,
          ctx.sandboxPath,
          {
            parentSessionKey: threadOf(ctx),
            task: `${args.message}\n\n(This carries on your earlier work in this conversation, agent ${agent.id}. Your final message is again your report to Edmund.)`,
            title: agent.title ?? undefined,
            name: agent.name ?? "Grok",
            role: "grok",
            engine: ENGINE,
            teamId: agent.teamId ?? undefined,
            brief,
            continueSession: agent.cliSessionId,
          },
          ownEnv,
        );
        return started(next, `${agent.id} carries on as Grok agent`);
      },
    },
    {
      name: "grok_ask",
      description:
        "Ask Grok something and get its answer inside this turn (usually 5 to 60 seconds): advice, a second opinion on a plan or a draft, a fact check, ideas, or a talk about a finished Grok agent's work (pass its id as thread). Grok can read this chat's folder and search the web but changes nothing. Pass the returned thread to carry the exchange on. For anything long, or that makes files, use grok_agent.",
      inputSchema: AskInput,
      handler: async (args) => {
        let executable: string;
        try {
          executable = grokExecutable(cfg.bin);
        } catch (err) {
          return text(err instanceof Error ? err.message : String(err), true);
        }
        const files = resolveFiles(ctx, args.files ?? []);
        if (!files.ok) return text(`files: ${files.why}`, true);

        let resumeSession: string | undefined;
        if (args.thread) {
          const asAgent = agents().get(args.thread);
          if (asAgent) {
            const own = ownAgent(args.thread);
            if (!own.ok) return text(own.why, true);
            if (own.agent.status === "pending" || own.agent.status === "running") {
              return text(
                `${own.agent.id} is still working. Tell it with grok_message, or wait for it to finish.`,
                true,
              );
            }
            if (!own.agent.cliSessionId) {
              return text(`${own.agent.id} has no conversation to talk over.`, true);
            }
            resumeSession = own.agent.cliSessionId;
          } else if (ownsThread(ctx.dataDir, ctx.sessionKey, args.thread)) {
            resumeSession = args.thread;
          } else {
            return text(`no Grok thread ${args.thread} in this conversation`, true);
          }
        }

        const prompt =
          files.files.length > 0
            ? `${args.message}\n\nFiles for this:\n${files.files.map((f) => `- ${f}`).join("\n")}`
            : args.message;
        const outcome = await runAsk({
          executable,
          workspace: ctx.sandboxPath,
          prompt,
          rules: askRules(ctx.sandboxPath),
          maxTurns: cfg.ask_max_turns,
          model: cfg.model,
          resumeSession,
          timeoutMs: cfg.ask_timeout_s * 1000,
          env: grokEnv(process.env),
        });
        if (outcome.session) rememberThread(ctx.dataDir, ctx.sessionKey, outcome.session);

        if (outcome.error) return text(`Grok could not answer: ${outcome.error}`, true);
        const lines = [outcome.text || "(Grok gave no answer)"];
        if (outcome.timedOut) {
          lines.push(
            "",
            `(Stopped after ${cfg.ask_timeout_s}s. Carry on with the thread below, or hand it to grok_agent if it is a long job.)`,
          );
        }
        if (outcome.files.length > 0) {
          lines.push("", "Files it made (in this chat's folder):", ...outcome.files);
        }
        if (outcome.session) lines.push("", `thread: ${outcome.session}`);
        return text(lines.join("\n"));
      },
    },
  ];
}

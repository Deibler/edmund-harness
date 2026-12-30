import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { postLine, whoIsWho } from "../../agents/channel-text.ts";
import { type HelperPost, claimPart, helperNamed, postAsHelper } from "../../agents/channel.ts";
import { JobStore } from "../../agents/job-store.ts";
import { namesOf } from "../../agents/names.ts";
import { AgentStore } from "../../agents/store.ts";
import type { Agent } from "../../agents/types.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef, ToolResult } from "./types.ts";

/**
 * What a helper has to work with the others: its job's channel, and nothing
 * that reaches a person. Who is posting, and in which job, come from the
 * environment its tool server was started in, never from an argument.
 */

/**
 * What a helper keeps of the assistant's tools: looking things up, making
 * things, reading a playbook. None of these reaches a person, starts a helper,
 * sets something for later or writes what Edmund remembers.
 */
export const HELPER_TOOLS: ReadonlySet<string> = new Set([
  "search_history",
  "get_message",
  "get_thread_context",
  "list_attachments",
  "semantic_search",
  "memory_search",
  "transcribe_audio",
  "analyze_video",
  "blind_check",
  "list_skills",
  "read_skill",
  "web_search",
  "web_fetch",
  "generate_image",
  "generate_audio",
  "generate_video",
  "list_image_models",
  "list_audio_models",
  "list_video_models",
  "check_bg_job",
]);

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text" as const, text: body }],
  isError,
});

const Words = (what: string, max = 4_000) => z.string().trim().min(3).max(max).describe(what);
const Status = z
  .string()
  .trim()
  .min(3)
  .max(80)
  .optional()
  .describe(
    "What you are doing now, in three to seven plain words: 'Comparing three hardware stores'. The person sees it beside your name.",
  );
const ReplyTo = z
  .number()
  .int()
  .positive()
  .optional()
  .describe("The number of the post you answer.");

const Update = z.object({
  text: Words("What the others need to know, in a sentence or two."),
  status: Status,
  to: z
    .string()
    .optional()
    .describe("One helper's name, when it is only for them. Leave out for everyone."),
  urgent: z
    .boolean()
    .optional()
    .describe(
      "With `to`: stop them in the middle of a step to hear it. Only when waiting would waste their work.",
    ),
  reply_to: ReplyTo,
});
const Finding = z.object({
  topic: Words("What it is about.", 60),
  evidence: Words(
    "What you saw, word for word or as the numbers were. Not your reading of it.",
    8_000,
  ),
  source: Words("Where: the address, the file and line, the command.", 1_000),
  conclusion: Words("What you make of it, in a sentence or two.", 1_000),
});
const Question = z.object({
  question: Words("One question, that can be answered without reading anything else.", 1_000),
  best_guess: Words("What you will go on with until you hear.", 1_000),
});
const Blocked = z.object({
  problem: Words("What stopped you.", 2_000),
  need: Words("What would let you go on.", 1_000),
});
const Part = z.object({ part: Words("The part you are starting on, in a few words.", 120) });
const Read = z.object({
  from: z.string().optional().describe("Only this helper's posts, or 'Edmund'."),
  kind: z
    .enum(["finding", "decision", "question", "update", "done"])
    .optional()
    .describe("Only posts of this kind."),
  post: z.number().int().positive().optional().describe("Only this post, in full."),
});
const Finish = z.object({
  result: Words("The whole result, ready to be used: it is what Edmund works from.", 40_000),
  files: z
    .array(z.string())
    .max(50)
    .describe("Every file you made that matters, by path. An empty list if there is none."),
  unchecked: Words(
    "What you did not check, or are not sure of. 'Nothing' only if that is so.",
    2_000,
  ),
});

export function helperTools(
  ctx: Pick<ToolContext, "sessionKey" | "dataDir" | "sandboxPath">,
): ToolDef[] {
  let opened: JobStore | null = null;
  const jobs = () => {
    opened ??= new JobStore(new AgentStore(ctx.dataDir));
    return opened;
  };
  const me = (): Agent => {
    const helper = jobs().agents.get(ctx.sessionKey.slice("agent:".length));
    if (!helper) throw new Error("this helper is not on record, so it has no channel");
    return helper;
  };
  const post = (input: HelperPost, done: string): ToolResult => {
    const posted = postAsHelper(jobs(), me(), input);
    return posted.ok ? text(`posted #${posted.post.seq}. ${done}`) : text(posted.why, true);
  };

  return [
    {
      name: "post_update",
      description:
        "Tell the others on your job something they need to know, or set the line that says what you are doing. Nobody is interrupted by it unless you say so.",
      inputSchema: Update,
      handler: async (args) => {
        if (args.status) jobs().agents.setStatusLine(me().id, args.status);
        const to = args.to ? helperNamed(jobs(), me().teamId ?? "", args.to) : null;
        if (args.to && !to)
          return text(`no helper called "${args.to}" on this job. ${others()}`, true);
        if (args.urgent && !to) return text("urgent needs `to`: one helper's name", true);
        return post(
          {
            kind: "update",
            body: { text: args.text },
            to: to?.id ?? null,
            urgent: args.urgent,
            replyTo: args.reply_to,
          },
          "Carry on.",
        );
      },
    },
    {
      name: "post_finding",
      description:
        "Put something you found out where everyone on the job can use it, with what you saw and where you saw it. It is kept as the job's notes.",
      inputSchema: Finding,
      handler: async (args) => {
        const topics = jobs().get(me().teamId ?? "")?.topics ?? [];
        const topic = topics.find((t) => t.toLowerCase() === args.topic.toLowerCase());
        if (topics.length > 0 && !topic) {
          return text(`topic must be one of: ${topics.join(", ")}`, true);
        }
        return post(
          { kind: "finding", body: { ...args, topic: topic ?? args.topic } },
          "The others see it at their next step.",
        );
      },
    },
    {
      name: "ask_question",
      description:
        "Ask Edmund something only he or the person can say. He hears it at once. Do not wait: go on with your best guess, and the answer reaches you when it comes.",
      inputSchema: Question,
      handler: async (args) =>
        post({ kind: "question", body: args }, "Go on with your best guess meanwhile."),
    },
    {
      name: "report_blocked",
      description:
        "Tell Edmund you cannot go on at all, and what you need. If you can go on with a guess, use ask_question.",
      inputSchema: Blocked,
      handler: async (args) =>
        post(
          { kind: "blocked", body: args },
          "Do what you still can. If there is nothing, hand in what you have with finish_work.",
        ),
    },
    {
      name: "claim_part",
      description:
        "Take a part of the work before you start on it, so that no two of you do the same one. The first to ask gets it.",
      inputSchema: Part,
      handler: async (args) => {
        const name = namesOf(jobs(), me().teamId ?? "");
        const got = claimPart(jobs(), me(), args.part);
        if (got.won) {
          const before = got.from
            ? ` ${name(got.from.agentId)} had it and has gone quiet: look at what it left first.`
            : "";
          return text(`it is yours.${before}`);
        }
        if ("why" in got) return text(got.why, true);
        const taken = jobs()
          .claims(me().teamId ?? "")
          .map((c) => `- ${c.part}: ${name(c.agentId)}`);
        return text(
          `${name(got.held.agentId)} ${got.done ? "has already done" : "has"} that. Take another part. Taken so far:\n${taken.join("\n")}`,
        );
      },
    },
    {
      name: "read_channel",
      description:
        "Look something up in your job's channel. New posts reach you by themselves, so this is for what came before you, or one post in full.",
      inputSchema: Read,
      handler: async (args) => {
        const jobId = me().teamId ?? "";
        const name = namesOf(jobs(), jobId);
        if (args.post) {
          const one = jobs().getPost(args.post);
          if (!one || one.jobId !== jobId) return text(`no post #${args.post} on this job`, true);
          return text(postLine(one, name, { full: true }));
        }
        const from = args.from?.trim().toLowerCase();
        const author = from === "edmund" ? "edmund" : from && helperNamed(jobs(), jobId, from)?.id;
        if (from && !author)
          return text(`no helper called "${args.from}" on this job. ${others()}`, true);
        const posts = jobs().posts(jobId, {
          ...(author ? { author } : {}),
          ...(args.kind ? { kinds: [args.kind] } : {}),
          limit: 40,
        });
        return text(
          posts.length > 0 ? posts.map((p) => postLine(p, name)).join("\n\n") : "nothing yet",
        );
      },
    },
    {
      name: "finish_work",
      description:
        "Hand your work in. This is the only way to: what you write anywhere else is read by nobody. Call it once, when the work is done or cannot be, then stop.",
      inputSchema: Finish,
      handler: async (args: z.infer<typeof Finish>) => {
        const files = args.files.map((f) => resolve(ctx.sandboxPath, f));
        const missing = files.filter((f) => !existsSync(f));
        if (missing.length > 0) {
          return text(`not there: ${missing.join(", ")}. Give each file's real path.`, true);
        }
        return post(
          { kind: "done", body: { ...args, files } },
          "Your work is handed in. Stop here.",
        );
      },
    },
  ];

  function others(): string {
    const job = jobs().get(me().teamId ?? "");
    const names = job ? whoIsWho(jobs(), job, me().id) : [];
    return names.length > 0 ? `On this job:\n${names.join("\n")}` : "You are the only one on it.";
  }
}

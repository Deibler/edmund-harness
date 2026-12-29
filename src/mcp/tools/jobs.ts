import { z } from "zod";
import { isWaiting } from "../../agents/capacity.ts";
import {
  EVIDENCE_CHARS,
  namesOf,
  postLine,
  standing,
  whoIsWho,
} from "../../agents/channel-text.ts";
import { helperNamed } from "../../agents/channel.ts";
import { JobStore } from "../../agents/job-store.ts";
import type { Job } from "../../agents/job-types.ts";
import { lastWords } from "../../agents/news.ts";
import {
  type LaunchEnvFor,
  cancelAgent,
  ownEnv,
  spawnHelpers,
  stopJob,
} from "../../agents/spawn.ts";
import { AgentStore } from "../../agents/store.ts";
import type { Agent } from "../../agents/types.ts";
import { listWork } from "../../background/work.ts";
import { isWithin, threadOf } from "../../sessions/key.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef, ToolResult } from "./types.ts";

/**
 * Edmund's side of a job: start it, talk in it, read it, stop it. He hears of
 * it by himself (agents/news.ts), so none of these is for waiting.
 */

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text" as const, text: body }],
  isError,
});

const HelperInput = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(24)
    .describe(
      "Its part in a word or two, as the person would say it: 'Forecast', 'Prices'. They see it.",
    ),
  role: z.string().trim().min(3).max(160).describe("What it answers for, in a line."),
  brief: z
    .string()
    .trim()
    .min(40)
    .describe(
      "What to do, and what to hand in: how many, how long, in what form. Then what it cannot know: limits, what was tried, exact paths and addresses. It starts blank.",
    ),
});
const StartInput = z.object({
  title: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .optional()
    .describe(
      "What it is for, in two to six plain words: 'Saturday's roof'. Needed for a new job.",
    ),
  they_get: z
    .string()
    .trim()
    .min(5)
    .max(200)
    .optional()
    .describe("What the person will have at the end, in a line. Needed for a new job."),
  helpers: z
    .array(HelperInput)
    .min(1)
    .max(8)
    .describe(
      "One for each part that can be worked on by itself. Most jobs need one. More than one is for parts that are really separate, or one that does the work and one that checks it.",
    ),
  topics: z
    .array(z.string().trim().min(2).max(60))
    .max(12)
    .optional()
    .describe("What findings may be about, when you want them sorted: ['weather', 'prices']."),
  job: z.string().optional().describe("Add these helpers to a job you already have, by its id."),
});
const PostInput = z.object({
  job: z.string().describe("The job's id."),
  text: z.string().trim().min(2).max(8_000).describe("What to say."),
  to: z
    .string()
    .optional()
    .describe("One helper's name. Leave out for everyone, or when `reply_to` says who."),
  reply_to: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("The number of the post you answer. It goes to whoever wrote it."),
  decision: z
    .enum(["mine", "theirs"])
    .optional()
    .describe(
      "Set when this settles something for the job: 'mine' if you decided, 'theirs' if you are passing on what the person said. It is kept as the job's notes.",
    ),
  urgent: z
    .boolean()
    .optional()
    .describe(
      "Stop them in the middle of a step to hear it. Otherwise they hear it at their next step.",
    ),
});
const WrongInput = z.object({
  post: z.number().int().positive().describe("The number of the post that is wrong."),
  why: z.string().trim().min(3).max(1_000).describe("What is wrong with it, and what is right."),
});
const ReadInput = z.object({
  job: z.string().optional().describe("The job's id. Leave out to see everything you have going."),
  helper: z
    .string()
    .optional()
    .describe("Only this helper: its brief, its posts, its whole result."),
  kind: z
    .enum(["finding", "decision", "question", "update", "done"])
    .optional()
    .describe("Only posts of this kind."),
});
const StopInput = z.object({
  job: z.string().describe("The job's id."),
  helper: z.string().optional().describe("Only this one. Leave out to stop the whole job."),
  why: z.string().trim().min(3).max(300).describe("Why, in a line. It is kept with the job."),
});

export function jobTools(ctx: ToolContext, launchEnv: LaunchEnvFor = ownEnv): ToolDef[] {
  let opened: JobStore | null = null;
  const jobs = () => {
    opened ??= new JobStore(new AgentStore(ctx.dataDir));
    return opened;
  };
  /** A job of this conversation. Anyone else's is as if it were not there. */
  const mine = (id: string): Job => {
    const job = jobs().get(id);
    if (!job || !isWithin(job.sessionKey, threadOf(ctx))) {
      throw new Error(`no job ${id} in this conversation. read_job() lists the ones there are.`);
    }
    return job;
  };
  const helperOf = (job: Job, who: string): Agent => {
    const helper = helperNamed(jobs(), job.id, who);
    if (!helper) {
      const names = jobs()
        .agents.listTeam(job.id)
        .map((a) => a.name);
      throw new Error(
        `no helper called "${who}" on "${job.title}". There are: ${names.join(", ")}`,
      );
    }
    return helper;
  };

  return [
    {
      name: "start_job",
      skill: "agents",
      description:
        "Give work to helpers so you stay free to talk: anything past about 30 seconds or a few steps. Say what the person will get, and one helper for each part. They work at once, talk in the job's channel, and cannot reach the person. You are told at once when one asks or is stuck, and given every result when the job is done. Do not wait or check on it: tell the person it is under way and end your turn.",
      inputSchema: StartInput,
      handler: async (args: z.infer<typeof StartInput>) => {
        if (!args.job && !(args.title && args.they_get)) {
          return text("a new job needs `title` and `they_get`", true);
        }
        const given = args.job ? mine(args.job) : null;
        const names = args.helpers.map((h) => h.name.toLowerCase());
        const there = given
          ? jobs()
              .agents.listTeam(given.id)
              .map((a) => a.name?.toLowerCase())
          : [];
        const twice = names.find((n, i) => names.indexOf(n) !== i || there.includes(n));
        if (twice) return text(`two helpers called "${twice}": give each its own name`, true);
        const { job, helpers } = startJob(given, args);
        const waiting = helpers.filter(isWaiting);
        return text(
          [
            `${given ? "added to" : "started"} job ${job.id}: "${job.title}"`,
            ...whoIsWho(jobs(), job),
            ...(waiting.length > 0
              ? [
                  "As many helpers as may run at once are running, so some wait and start by themselves. Do not start them again.",
                ]
              : []),
            "",
            "You are told when there is something to know. Tell the person, then end your turn.",
          ].join("\n"),
        );
      },
    },
    {
      name: "post_to_job",
      description:
        "Say something to the helpers on a job: an answer, more to go on, a decision. They hear it at their next step.",
      inputSchema: PostInput,
      handler: async (args) => {
        const job = mine(args.job);
        const answered = args.reply_to ? jobs().getPost(args.reply_to) : null;
        if (args.reply_to && answered?.jobId !== job.id) {
          return text(`no post #${args.reply_to} on "${job.title}"`, true);
        }
        const asker = answered ? jobs().agents.get(answered.author) : null;
        const to = args.to ? helperOf(job, args.to) : asker;
        const post = jobs().post({
          jobId: job.id,
          author: "edmund",
          to: to?.id ?? null,
          urgent: args.urgent,
          replyTo: args.reply_to,
          ...(args.decision
            ? {
                kind: "decision",
                body: { text: args.text, from: args.decision === "theirs" ? "person" : "edmund" },
              }
            : { kind: "message", body: { text: args.text } }),
        });
        return text(
          `posted #${post.seq} to ${to ? (to.name ?? to.id) : "everyone"}. ${hears(to, args.urgent)}`,
        );
      },
    },
    {
      name: "mark_wrong",
      description:
        "Mark something posted in a job as wrong. It stays, crossed out, and the helpers are told not to rely on it.",
      inputSchema: WrongInput,
      handler: async (args) => {
        const post = jobs().getPost(args.post);
        if (!post) return text(`no post #${args.post}`, true);
        const job = mine(post.jobId);
        jobs().agents.immediate(() => {
          jobs().markWrong(post.seq, args.why);
          jobs().post({
            jobId: job.id,
            author: "edmund",
            kind: "wrong",
            body: { post: post.seq, why: args.why },
            replyTo: post.seq,
          });
        });
        return text(`#${post.seq} is marked wrong, and everyone on "${job.title}" is told.`);
      },
    },
    {
      name: "read_job",
      description:
        "Look at a job: who is doing what, and what they have posted. Without a job, everything you have going in this conversation, with slow tools you started in the background. For when the person asks how it is going, or you need the whole of something.",
      inputSchema: ReadInput,
      handler: async (args) => {
        if (!args.job) return text(everything());
        const job = mine(args.job);
        const helper = args.helper ? helperOf(job, args.helper) : null;
        const name = namesOf(jobs(), job.id);
        const posts = jobs().posts(job.id, {
          ...(helper ? {} : { limit: 60 }),
          ...(args.kind ? { kinds: [args.kind] } : {}),
        });
        const shown = helper
          ? posts.filter((p) => p.author === helper.id || p.to === helper.id)
          : posts.filter((p) => p.kind !== "over");
        const words = helper && !helper.reportSeq ? lastWords(helper) : "";
        // A result he was shown only the start of is still to come to him.
        const read = shown.filter(
          (p) => p.kind !== "done" || helper || p.body.result.length <= EVIDENCE_CHARS,
        );
        jobs().agents.immediate(() => jobs().markHeard(read.map((p) => p.seq)));
        return text(
          [
            `"${job.title}" (${job.id}), ${job.endedAt ? "finished" : "under way"}, started ${ago(job.createdAt)} ago`,
            ...(helper
              ? [`${helper.name}: ${standing(helper)}`, "", "Its brief:", helper.task]
              : whoIsWho(jobs(), job)),
            "",
            ...(shown.length > 0
              ? shown.map((p) => postLine(p, name, { full: helper !== null }))
              : ["(nothing posted yet)"]),
            ...(words ? ["", "Its last words, which may be partial:", words] : []),
          ].join("\n"),
        );
      },
    },
    {
      name: "stop_job",
      description:
        "Stop a job, or one helper on it, now. What they had is kept. Use it the moment the person changes their mind.",
      inputSchema: StopInput,
      handler: async (args) => {
        const job = mine(args.job);
        const why = `stopped by Edmund: ${args.why}`;
        if (args.helper) {
          const helper = helperOf(job, args.helper);
          return cancelAgent(jobs().agents, helper.id, why, "edmund")
            ? text(`${helper.name} is stopped.`)
            : text(`${helper.name} is ${standing(helper)}; there is nothing to stop.`);
        }
        const stopped = stopJob(jobs().agents, job.id, why, "edmund");
        // What was still on its way to him comes with this, and not later:
        // nothing more is heard from a job he stopped.
        const left = jobs()
          .unheard()
          .filter((u) => u.post.jobId === job.id && !u.ringId)
          .map((u) => u.post);
        jobs().agents.immediate(() => jobs().markHeard(left.map((p) => p.seq)));
        const name = namesOf(jobs(), job.id);
        const lines = left.filter((p) => p.kind !== "ended").map((p) => postLine(p, name));
        return text(
          [
            `"${job.title}" is stopped${stopped > 0 ? `, and ${stopped} helper(s) with it` : ""}.`,
            ...(lines.length > 0
              ? ["", "Posted before that and not yet told to you:", ...lines]
              : []),
          ].join("\n"),
        );
      },
    },
  ];

  function startJob(given: Job | null, args: z.infer<typeof StartInput>) {
    const job =
      given ??
      jobs().create({
        sessionKey: threadOf(ctx),
        title: args.title!,
        outcome: args.they_get,
        topics: args.topics,
      });
    if (given && args.topics) jobs().addTopics(job.id, args.topics);
    const helpers = spawnHelpers(
      jobs().agents,
      ctx.dataDir,
      ctx.sandboxPath,
      args.helpers.map((h) => ({
        parentSessionKey: threadOf(ctx),
        teamId: job.id,
        name: h.name,
        role: h.role,
        title: args.helpers.length > 1 ? `${job.title}: ${h.name}` : job.title,
        task: h.brief,
      })),
      launchEnv,
    );
    return { job, helpers };
  }

  /** When a post will be heard. */
  function hears(to: Agent | null, urgent = false): string {
    if (to && to.status !== "pending" && to.status !== "running") {
      return `It is ${standing(to)}, so it will not hear this.`;
    }
    return urgent
      ? "They stop what they are doing to hear it."
      : "They hear it at their next step.";
  }

  function everything(): string {
    const within = threadOf(ctx);
    const lines = jobs()
      .list({ within, limit: 12 })
      .filter((j) => !j.quiet)
      .flatMap((j) => [
        `"${j.title}" (${j.id}) ${j.endedAt ? `finished ${ago(j.endedAt)} ago` : `under way, ${ago(j.createdAt)}`}`,
        ...(j.endedAt ? [] : whoIsWho(jobs(), j).map((l) => `  ${l}`)),
      ]);
    const tools = listWork({ agents: jobs().agents, jobs: ctx.bgJobs }, { within, limit: 40 })
      .filter((w) => w.kind === "tool")
      .slice(0, 10)
      .map((w) => `- ${w.what} [${w.state}] ${ago(w.startedAt)} ago (${w.id})`);
    const all = [...lines, ...(tools.length > 0 ? ["Slow tools:", ...tools] : [])];
    return all.length > 0 ? all.join("\n") : "nothing in the background for this conversation";
  }
}

function ago(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 90) return `${s}s`;
  if (s < 5_400) return `${Math.round(s / 60)}m`;
  return s < 172_800 ? `${Math.round(s / 3_600)}h` : `${Math.round(s / 86_400)}d`;
}

import { isWaiting } from "../../agents/capacity.ts";
import { EVIDENCE_CHARS, postLine, standing, whoIsWho } from "../../agents/channel-text.ts";
import { helperNamed } from "../../agents/channel.ts";
import { copyOfConversation } from "../../agents/copy.ts";
import { type Said, canStartAgain, redirectHelper, tellHelper } from "../../agents/direct.ts";
import type { drawJobCard } from "../../agents/job-card.ts";
import { JobStore } from "../../agents/job-store.ts";
import type { Job } from "../../agents/job-types.ts";
import { namesOf } from "../../agents/names.ts";
import { lastWords } from "../../agents/news.ts";
import {
  type LaunchEnvFor,
  cancelAgent,
  ownEnv,
  spawnHelpers,
  stopJob,
} from "../../agents/spawn.ts";
import { AgentStore } from "../../agents/store.ts";
import { triggerLines } from "../../agents/trigger-text.ts";
import type { Agent, ConversationCopy } from "../../agents/types.ts";
import { listWork } from "../../background/work.ts";
import { ownWorkerArgs } from "../../claude/worker-file.ts";
import { isWithin, threadOf } from "../../sessions/key.ts";
import type { ToolContext } from "../context.ts";
import { backgroundFor } from "./helper-background.ts";
import {
  PostInput,
  ReadInput,
  RedirectInput,
  type StartArgs,
  StartInput,
  StopInput,
  WrongInput,
} from "./job-inputs.ts";
import { Follow, type FollowArgs, canFollow, jobLinks } from "./job-link.ts";
import { setTriggers, triggerProblem } from "./job-triggers.ts";
import type { ToolDef, ToolResult } from "./types.ts";

/**
 * Edmund's side of a job: start it, talk in it, read it, stop it. He hears of
 * it by himself (agents/news.ts), so none of these is for waiting.
 */

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text" as const, text: body }],
  isError,
});

export function jobTools(
  ctx: ToolContext,
  launchEnv: LaunchEnvFor = ownEnv,
  draw?: typeof drawJobCard,
): ToolDef[] {
  let opened: JobStore | null = null;
  const jobs = () => {
    opened ??= new JobStore(new AgentStore(ctx.dataDir));
    return opened;
  };
  const links = canFollow(ctx) ? jobLinks(ctx, jobs, draw) : null;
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
      inputSchema: links ? StartInput.extend({ follow: Follow }) : StartInput,
      handler: async (args: StartArgs & { follow?: FollowArgs }) => {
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
        const wrong = triggerProblem(args, given, [...there, ...names]);
        if (wrong) return text(wrong, true);
        const copy = args.helpers.some((h) => h.copy_of_me) ? copyOfMe() : null;
        if (copy && "problem" in copy) return text(copy.problem, true);
        const { job, helpers } = startJob(given, args, copy);
        const waiting = helpers.filter((h) => isWaiting(h) && h.heldAt === null);
        // One link a job, given as it starts: none for helpers added to it.
        const link = links && args.follow && !given ? await links.forNew(job, args.follow) : null;
        return text(
          [
            `${given ? "added to" : "started"} job ${job.id}: "${job.title}"`,
            ...whoIsWho(jobs(), job),
            ...triggersOf(job),
            ...(waiting.length > 0
              ? [
                  "As many helpers as may run at once are running, so some wait and start by themselves. Do not start them again.",
                ]
              : []),
            ...(link ? ["", link] : []),
            "",
            "You are told when there is something to know. Tell the person, then end your turn.",
          ].join("\n"),
        );
      },
    },
    {
      name: "post_to_job",
      description:
        "Say something to the helpers on a job: an answer, more to go on, a decision. They hear it at their next step. One helper that has finished, told something with `to` or `reply_to`, takes its work up again from where it left off. To change what one is doing, use redirect_helper.",
      inputSchema: PostInput,
      handler: async (args) => {
        const job = mine(args.job);
        const answered = args.reply_to ? jobs().getPost(args.reply_to) : null;
        if (args.reply_to && answered?.jobId !== job.id) {
          return text(`no post #${args.reply_to} on "${job.title}"`, true);
        }
        const asker = answered ? jobs().agents.get(answered.author) : null;
        const to = args.to ? helperOf(job, args.to) : asker;
        const said = tellHelper(jobs(), {
          jobId: job.id,
          to,
          text: args.text,
          decision: args.decision && (args.decision === "theirs" ? "person" : "edmund"),
          urgent: args.urgent,
          replyTo: args.reply_to,
        });
        return text(
          `posted #${said.post.seq} to ${to ? to.name : "everyone"}. ${hears(job, to, said, args.urgent)}`,
        );
      },
    },
    {
      name: "redirect_helper",
      description:
        "Give one helper another task in place of the one it has, now. It is stopped in the middle of its step, keeps what it has learned, and carries on with the new one. One that has finished takes it up too.",
      inputSchema: RedirectInput,
      handler: async (args) => {
        const job = mine(args.job);
        const helper = helperOf(job, args.helper);
        if (isEnded(helper) && !canStartAgain(helper)) {
          return text(`${helper.name} is ${standing(helper)}, and cannot be started again.`, true);
        }
        const said = redirectHelper(jobs(), helper, args.task, args.why);
        const now = isEnded(helper)
          ? `It was ${standing(helper)}, and goes on with this from where it left off.`
          : helper.status === "pending"
            ? "It had not started, and starts on this instead."
            : "It is stopped where it is and goes on with this.";
        return text(`${helper.name} has its new task (#${said.post.seq}). ${now}`);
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
              : [...whoIsWho(jobs(), job), ...triggersOf(job)]),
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
    ...(links ? [links.tool] : []),
  ];

  function startJob(given: Job | null, args: StartArgs, copy: ConversationCopy | null) {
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
        held: h.starts_when !== undefined,
        // A copy knows what was said.
        ...(h.copy_of_me && copy ? { copyOf: copy } : { brief: backgroundFor(ctx, h.brief) }),
      })),
      launchEnv,
      () => setTriggers(jobs(), job, args),
    );
    return { job, helpers };
  }

  /** What a helper started as a copy of this conversation carries on. */
  function copyOfMe(): ConversationCopy | { problem: string } {
    const access = process.env.EDMUND_HOST_ACCESS === "full" ? "full" : "sandboxed";
    return copyOfConversation(ownWorkerArgs(ctx.sandboxPath), ctx.sandboxPath, access);
  }

  function triggersOf(job: Job): string[] {
    const lines = triggerLines(jobs(), job.id);
    return lines.length > 0 ? ["By itself:", ...lines] : [];
  }

  /** When a post will be heard. `to` is how the helper stood before it. */
  function hears(job: Job, to: Agent | null, said: Said, urgent = false): string {
    if (to && said.startsAgain) {
      return `It was ${standing(to)}, and takes its work up again with this. You are told when it hands it in.`;
    }
    if (to && isEnded(to)) return `It is ${standing(to)}, so it will not hear this.`;
    if (to?.status === "pending") return "It has not started, and reads this when it does.";
    if (!to && jobs().agents.listTeam(job.id).every(isEnded)) {
      return "Nobody is working on it any more, so nobody hears this. Say it to one of them with `to` and it takes its work up again.";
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

const isEnded = (a: Agent) => a.status !== "pending" && a.status !== "running";

function ago(at: number): string {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 90) return `${s}s`;
  if (s < 5_400) return `${Math.round(s / 60)}m`;
  return s < 172_800 ? `${Math.round(s / 3_600)}h` : `${Math.round(s / 86_400)}d`;
}

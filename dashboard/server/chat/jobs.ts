import { realpathSync, statSync } from "node:fs";
import { basename, sep } from "node:path";
import { openAsks } from "../../../src/agents/asks.ts";
import { lastHeard } from "../../../src/agents/channel.ts";
import { JobLinks } from "../../../src/agents/job-links.ts";
import { JobStore } from "../../../src/agents/job-store.ts";
import type { Job, Post, Trigger } from "../../../src/agents/job-types.ts";
import { type Names, namesOf } from "../../../src/agents/names.ts";
import { cancelAgent, parentSandboxOf, stopJob } from "../../../src/agents/spawn.ts";
import { starterOf } from "../../../src/agents/trigger-text.ts";
import type { Agent } from "../../../src/agents/types.ts";
import { isOperatorDm } from "../../../src/security/policy.ts";
import { conversationKey, isWithin, taskOf } from "../../../src/sessions/key.ts";
import type { PlainStore } from "../../../src/webchat/plain/store.ts";
import { wordsForTask } from "../../../src/webchat/plain/tasks.ts";
import type { ChatDeps } from "./deps.ts";
import { linesOf, shownWhen } from "./job-lines.ts";
import { tagOf } from "./tag.ts";
import { fileOf } from "./timeline.ts";
import type {
  HelperState,
  JobHelper,
  JobPage,
  JobRead,
  JobResult,
  JobTrigger,
  WorkStatus,
} from "./types.ts";
import type { Work } from "./work.ts";

/**
 * Jobs, for the page they are watched on: who is on one, what they say to each
 * other, and what came of it. It is read from the records the helpers and
 * Edmund work from, and keeps none of its own.
 *
 * As with a single agent (work.ts), what was said on a job is for the operator
 * only. And a job is only ever found from the conversation it belongs to.
 */

/** How exactly a page is told when a helper was last heard from: any finer,
 *  and every look at it would find something new. */
const HEARD_TO_MS = 15_000;
const STOPPED = "stopped from the website";

const isAtWork = (a: Agent) => a.status === "pending" || a.status === "running";

export class Jobs {
  private readonly jobs: JobStore;
  private readonly links: JobLinks;

  constructor(
    private readonly deps: ChatDeps,
    private readonly plain: PlainStore,
    private readonly work: Work,
  ) {
    this.jobs = new JobStore(deps.agents);
    this.links = new JobLinks(this.jobs);
  }

  /** The job as it is now, unless that is what `seen` was the tag of. */
  read(sessionKey: string, id: string, seen?: string): JobRead | null {
    const job = this.find(sessionKey, id);
    if (!job) return null;
    // Without a tag it has just been opened. After that the page asks again by itself.
    if (!seen) this.links.looked(sessionKey, job.id);
    const page = this.page(sessionKey, job);
    const tag = tagOf(page);
    return { tag, job: tag === seen ? null : page };
  }

  /** What the operator says in a channel is for Edmund, who passes it on (agents/news.ts). */
  post(sessionKey: string, id: string, text: string): boolean {
    const job = this.find(sessionKey, id);
    if (!job || !this.isFull(sessionKey)) return false;
    this.jobs.post({ jobId: job.id, author: "person", kind: "message", body: { text } });
    return true;
  }

  /** Stop all of it, or one helper. Edmund hears of it. */
  stop(sessionKey: string, id: string, helperId: string | null): boolean {
    const job = this.find(sessionKey, id);
    if (!job) return false;
    if (helperId === null) {
      stopJob(this.jobs.agents, job.id, STOPPED, "person");
      return true;
    }
    const helper = this.jobs.agents.get(helperId);
    if (helper?.teamId !== job.id) return false;
    cancelAgent(this.jobs.agents, helper.id, STOPPED, "person");
    return true;
  }

  /** A file a helper handed in, when it is in the conversation's own folder. */
  file(sessionKey: string, helperId: string, index: number): string | null {
    const helper = this.jobs.agents.get(helperId);
    if (!helper || !isWithin(helper.parentSessionKey, sessionKey)) return null;
    if (!this.isFull(sessionKey)) return null;
    return inFolder(helper, this.handedIn(helper)?.body.files[index]);
  }

  private page(sessionKey: string, job: Job): JobPage {
    const full = this.isFull(sessionKey);
    const posts = this.jobs.posts(job.id);
    const helpers = this.jobs.agents.listTeam(job.id).sort((a, b) => a.spawnedAt - b.spawnedAt);
    const triggers = this.jobs.triggers(job.id);
    const name = namesOf(this.jobs, job.id);
    const words = this.plain.of(sessionKey);
    const results = full ? helpers.flatMap((h) => this.result(h) ?? []) : [];
    results.sort((a, b) => b.at - a.at);
    const last = helpers.find((h) => h.id === results[0]?.helper);
    return {
      id: job.id,
      title: job.title,
      outcome: job.outcome,
      summary: (job.endedAt && last && wordsForTask(words, last)?.line) || null,
      task: taskOf(job.sessionKey),
      startedMs: job.createdAt,
      endedMs: job.endedAt,
      status: statusOf(job, helpers),
      full,
      helpers: helpers.map((h) => this.helper(h, triggers, posts, full)),
      lines: linesOf({ posts, helpers, triggers, name }, full),
      triggers: triggers
        .filter((t) => full || t.action === "start")
        .map((t) => this.trigger(t, job, name, full)),
      results,
    };
  }

  private helper(
    a: Agent,
    triggers: readonly Trigger[],
    posts: readonly Post[],
    full: boolean,
  ): JobHelper {
    const starter = starterOf(triggers, a);
    const heard = lastHeard(a);
    return {
      id: a.id,
      name: a.name ?? a.title ?? "Agent",
      role: full ? a.role : null,
      copy: a.copy,
      state: stateOf(a, posts),
      doing: a.status === "running" ? (full && a.statusLine) || this.work.doingNow(a) : null,
      startsWhen: starter && shownWhen(this.jobs, starter, full),
      startsAfter: starter?.who ?? null,
      startedMs: a.spawnedAt,
      heardMs: isAtWork(a) ? heard - (heard % HEARD_TO_MS) : heard,
      endedMs: a.finishedAt,
      why: full ? a.stopReason : null,
    };
  }

  private trigger(t: Trigger, job: Job, name: Names, full: boolean): JobTrigger {
    const does = {
      start: `${name(t.to ?? "")} starts`,
      wake: "Edmund is told",
      message: `${t.to ? name(t.to) : "everyone"} is told: ${t.text ?? ""}`,
    }[t.action];
    const fired = t.fired.length > 0;
    return {
      starts: t.action === "start" ? t.to : null,
      text: `When ${shownWhen(this.jobs, t, full)}, ${does}`,
      state: fired ? "fired" : t.over || job.endedAt ? "never" : "set",
    };
  }

  private result(helper: Agent): JobResult | null {
    const post = this.handedIn(helper);
    if (!post) return null;
    const files = post.body.files.flatMap((path, i) => {
      const real = inFolder(helper, path);
      if (!real) return [];
      return [fileOf(basename(path), statSync(real).size, `/files/job/${helper.id}/${i}`)];
    });
    const { result, unchecked } = post.body;
    return { helper: helper.id, at: post.at, text: result, unchecked, files };
  }

  private handedIn(helper: Agent): Post<"done"> | null {
    if (helper.status !== "done" || helper.reportSeq === null) return null;
    const post = this.jobs.getPost(helper.reportSeq);
    return post?.kind === "done" ? post : null;
  }

  /** A job of this conversation, and of no other. */
  find(sessionKey: string, id: string): Job | null {
    const job = this.jobs.get(id);
    return job && isWithin(job.sessionKey, sessionKey) ? job : null;
  }

  private isFull = (sessionKey: string) =>
    isOperatorDm(this.deps.config, conversationKey(sessionKey));
}

function stateOf(a: Agent, posts: readonly Post[]): HelperState {
  switch (a.status) {
    case "pending":
      return a.heldAt !== null ? "held" : a.queuedAt !== null ? "queued" : "starting";
    case "running": {
      const asks = openAsks(posts).filter((p) => p.author === a.id);
      if (asks.length === 0) return "working";
      return asks.some((p) => p.kind === "blocked") ? "stuck" : "asking";
    }
    case "canceled":
      return "stopped";
    default:
      return a.status;
  }
}

function statusOf(job: Job, helpers: readonly Agent[]): WorkStatus {
  if (job.endedAt === null)
    return helpers.some((h) => h.status === "running") ? "running" : "waiting";
  if (job.stoppedBy) return "stopped";
  if (helpers.some((h) => h.status === "done")) return "done";
  return helpers.some((h) => h.status === "failed") ? "failed" : "stopped";
}

/** The real path of a file, when that is in the folder of its conversation. */
function inFolder(helper: Agent, path: string | undefined): string | null {
  if (!path) return null;
  try {
    const real = realpathSync(path);
    const folder = realpathSync(parentSandboxOf(helper.sandboxPath)) + sep;
    return real.startsWith(folder) && statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

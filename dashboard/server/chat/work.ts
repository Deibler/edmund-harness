import { readFileSync, statSync } from "node:fs";
import { JobStore } from "../../../src/agents/job-store.ts";
import { isChannelStep } from "../../../src/agents/record.ts";
import { starterOf } from "../../../src/agents/trigger-text.ts";
import type { Agent } from "../../../src/agents/types.ts";
import type { BgJob } from "../../../src/background/store.ts";
import { isOperatorDm } from "../../../src/security/policy.ts";
import { conversationKey, isWithin, taskOf } from "../../../src/sessions/key.ts";
import { TASKS_SHOWN } from "../../../src/webchat/plain/start.ts";
import type { PlainStore } from "../../../src/webchat/plain/store.ts";
import { wordsForTask } from "../../../src/webchat/plain/tasks.ts";
import { AgentRecords, atPresent, entriesOf } from "./agent-record.ts";
import type { ChatDeps } from "./deps.ts";
import { shownWhen } from "./job-lines.ts";
import { TaskTopics } from "./task-topic.ts";
import { topicsOf } from "./topic-list.ts";
import type { AgentPage, AgentRecord, WorkItem, WorkStatus } from "./types.ts";

/**
 * What Edmund has going for a conversation outside its turns: agents he sent
 * off and jobs running in the background.
 *
 * An agent's instructions are Edmund's own note to it, and its report is a
 * note back: either can hold what he knows from elsewhere, so only the
 * operator is shown them, and the sentence made from them. Everyone else sees
 * what it is for in a few words, each kind of step it takes, and how it ended.
 */

const RESULT_BYTES = 200_000;
/** A step in the background that is over sooner is part of an answer, not a task. */
const SHORT_JOB_MS = 60_000;

const STATUS: Record<Agent["status"] | BgJob["status"], WorkStatus> = {
  pending: "waiting",
  running: "running",
  done: "done",
  failed: "failed",
  canceled: "stopped",
};

const JOBS: Array<[RegExp, string]> = [
  [/^generate_image/, "Making an image"],
  [/^generate_video/, "Making a video"],
  [/^generate_audio/, "Making audio"],
  [/video/, "Watching a video"],
  [/transcribe/, "Transcribing audio"],
  [/^(cf_|web_)/, "Reading the web"],
];

const firstLine = (text: string, max: number) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

/** "parts-photo_check" as a title: "Parts photo check". */
const titled = (role: string) => {
  const words = role.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export class Work {
  private readonly records = new AgentRecords();
  private readonly topics = new TaskTopics();
  private readonly jobs: JobStore;

  constructor(
    private readonly deps: ChatDeps,
    private readonly plain: PlainStore,
  ) {
    this.jobs = new JobStore(deps.agents);
  }

  list(sessionKey: string): WorkItem[] {
    const toItem = this.toItem(sessionKey);
    const agents = this.deps.agents.list({ within: sessionKey, limit: TASKS_SHOWN }).map(toItem);
    const jobs = this.deps.bgJobs
      .listForSession(sessionKey, TASKS_SHOWN)
      .map(jobItem)
      .filter((j) => (j.endedMs ?? Date.now()) - j.startedMs >= SHORT_JOB_MS);
    return [...agents, ...jobs].sort((a, b) => b.startedMs - a.startedMs).slice(0, TASKS_SHOWN);
  }

  /** One of this conversation's agents, or null. */
  item(sessionKey: string, id: string): WorkItem | null {
    const agent = this.agent(sessionKey, id);
    return agent && this.toItem(sessionKey)(agent);
  }

  /** What there is to read about one of them, but for what was said. */
  agentPage(sessionKey: string, id: string): Omit<AgentPage, "messages"> | null {
    const agent = this.agent(sessionKey, id);
    if (!agent) return null;
    const full = isOperatorDm(this.deps.config, sessionKey);
    return {
      item: this.toItem(sessionKey)(agent),
      job: this.jobs.get(agent.teamId ?? "")?.id ?? null,
      asked: full ? this.firstAsked(agent) : null,
      result: full && agent.status === "done" ? report(agent.resultPath) : null,
    };
  }

  /** What it was sent off with. A redirect puts another task in its place. */
  private firstAsked(agent: Agent): string {
    const [first] = this.jobs
      .posts(agent.teamId ?? "", { kinds: ["redirect"] })
      .filter((p) => p.to === agent.id);
    return first?.kind === "redirect" ? first.body.was : agent.task;
  }

  /** What an agent said and did, from the `after`th thing on. */
  record(sessionKey: string, id: string, after: number): AgentRecord | null {
    const agent = this.agent(sessionKey, id);
    if (!agent) return null;
    const entries = this.entries(agent);
    return { entries: entries.slice(after), total: entries.length };
  }

  /** What each running agent is doing at this moment. */
  doing(sessionKey: string): Record<string, string> {
    const running = this.deps.agents.list({ within: sessionKey, status: "running" });
    return Object.fromEntries(running.map((a) => [a.id, this.doingNow(a)]));
  }

  /** The kind of step an agent is at. */
  doingNow = (agent: Agent): string => atPresent(this.entries(agent));

  private entries(agent: Agent) {
    const full = isOperatorDm(this.deps.config, conversationKey(agent.parentSessionKey));
    const all = this.records.of(agent);
    // What was said to and by a helper is in its job's channel, which stands beside its steps.
    const onJob = agent.teamId !== null && this.jobs.get(agent.teamId) !== null;
    const own = onJob ? all.filter((d) => d.kind !== "told" && !isChannelStep(d)) : all;
    return entriesOf(agent, own, full);
  }

  private toItem(sessionKey: string): (a: Agent) => WorkItem {
    const full = isOperatorDm(this.deps.config, sessionKey);
    const words = this.plain.of(sessionKey);
    const topicOf = this.topics.among(sessionKey, topicsOf(this.deps, sessionKey).items);
    const shared = this.jobs.shared(sessionKey);
    return (a) => {
      const plain = wordsForTask(words, a);
      const job = shared.get(a.teamId ?? "");
      const team = a.teamId === null || job === undefined ? null : { id: a.teamId, ...job };
      const whole = a.title ?? plain?.title ?? (a.role ? titled(a.role) : null);
      // Among others on a job it goes by its name there: the job stands over it.
      const named = (team?.title && a.name) || whole;
      const task = { startedMs: a.spawnedAt, title: whole ?? "", asked: a.task };
      return {
        id: a.id,
        kind: "agent",
        title: named ?? (full ? firstLine(a.task, 60) : "Something on the side"),
        team,
        topicId: topicOf(a.id, task),
        task: taskOf(a.parentSessionKey),
        outcome: plain?.line || null,
        status: STATUS[a.status],
        startsWhen: this.startsWhen(a, full),
        startedMs: a.spawnedAt,
        endedMs: a.finishedAt,
      };
    };
  }

  /** What one that is held back waits for. */
  private startsWhen(a: Agent, full: boolean): string | null {
    if (a.heldAt === null) return null;
    const starter = starterOf(this.jobs.triggers(a.teamId ?? ""), a);
    return starter && shownWhen(this.jobs, starter, full);
  }

  private agent(sessionKey: string, id: string): Agent | null {
    const agent = this.deps.agents.get(id);
    return agent && isWithin(agent.parentSessionKey, sessionKey) ? agent : null;
  }
}

function jobItem(j: BgJob): WorkItem {
  return {
    id: j.id,
    kind: "step",
    title: JOBS.find(([pattern]) => pattern.test(j.toolName))?.[1] ?? "Something on the side",
    team: null,
    topicId: null,
    task: taskOf(j.sessionKey),
    outcome: null,
    status: STATUS[j.status],
    startsWhen: null,
    startedMs: j.startedAt ?? j.createdAt,
    endedMs: j.finishedAt,
  };
}

function report(path: string): string | null {
  try {
    return statSync(path).size > RESULT_BYTES
      ? `${readFileSync(path, "utf8").slice(0, RESULT_BYTES)}\n\n(cut here: the rest is in the file)`
      : readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

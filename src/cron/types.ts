import type { AgentHandoff } from "../util/agent-handoff.ts";

export type CronJob = {
  id: string;
  /** Session key to deliver into (imessage:dm:... or imessage:group:...) */
  sessionKey: string;
  /** The message the model sees when the job fires. E.g. "Reminder: stand up" */
  systemEvent: string;
  /** Schedule spec — either unix-ms (one-shot) or 5-field cron expr (recurring) */
  schedule: JobSchedule;
  nextFireMs: number;
  createdAt: number;
  lastFiredMs: number | null;
  status: "active" | "done" | "canceled" | "paused";
  /**
   * How many ms past nextFireMs the job may still run. If the daemon was
   * down and resumes 4 hours late, a morning-brief job with gracePeriodMs=
   * 1800000 (30 min) will be skipped rather than fired stale. Null = no
   * grace (always fires when due, used for system events like pokes/retries).
   */
  gracePeriodMs: number | null;
  /**
   * Absolute image paths the fire path should embed as multimodal content
   * blocks on the next model turn. Used when the wake-up references an
   * image the model needs to SEE (not just know the path of) — e.g. a
   * generate_image bg-job completion. Null/undefined = text-only wake-up.
   */
  attachImages: string[] | null;
  /**
   * True only when harness code wrote every word of systemEvent (a kitchen
   * wake). The screen's safety check hears such an event as the harness's own
   * request. Anything a model, an agent or a relayed message could have
   * written is false, as is every row from before the column existed.
   */
  harnessWritten: boolean;
  /**
   * What the fire runs in. "conversation" (the default, and every row from
   * before the column) resumes the chat's own model session: right for a
   * reminder, which needs what was said. "fresh" runs in a small session of
   * its own with the chat's sandbox and tools: right for a self-contained
   * recurring job, which otherwise pays to resume 100k tokens or more to
   * send one thing. What a fresh fire sent is shown to the conversation at
   * its next turn (`takeFreshFireNotes`).
   */
  context?: JobContext;
  /**
   * An agent to start when it fires, in place of a turn of the conversation:
   * systemEvent is its task, and its finished result wakes the conversation
   * (agents/handoff.ts). Null or absent for every other job.
   */
  agent?: AgentHandoff | null;
};

export type JobContext = "conversation" | "fresh";

/** A fresh fire, kept until the conversation's next turn is told of it. */
export type FreshFireNote = {
  jobId: string;
  event: string;
  startedMs: number;
  endedMs: number;
  /** What it sent, read from chat.db when it ended. */
  sends: string[];
};

export type JobSchedule =
  | { kind: "once"; atMs: number }
  | { kind: "cron"; expr: string; tz?: string };

export type JobInput = {
  /** Given by a caller that must not make the same job twice: one that is
   *  there already is left as it is, and returned. */
  id?: string;
  sessionKey: string;
  systemEvent: string;
  schedule: JobSchedule;
  /** Grace period in ms. Defaults to null (no grace) for system events; set
   *  explicitly for user-facing scheduled reminders. */
  gracePeriodMs?: number | null;
  /** See CronJob.attachImages. Omit for text-only wake-ups. */
  attachImages?: string[];
  /** See CronJob.harnessWritten. Omit unless harness code wrote the whole event. */
  harnessWritten?: boolean;
  /** See CronJob.context. Omit for the conversation's own session. */
  context?: JobContext;
  /** See CronJob.agent. Omit for a turn of the conversation. */
  agent?: AgentHandoff | null;
};

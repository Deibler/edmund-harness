/**
 * Sub-agent types. An agent is a detached CLI process doing a
 * task on Edmund's behalf while the main iMessage loop stays responsive.
 *
 * Agents are scoped to a parent session (the iMessage conversation that
 * spawned them) and to a job (job-types.ts). Their result files and
 * work directories live inside the parent's sandbox so a per-conversation
 * cleanup naturally reaps stale agents too.
 */

export type AgentStatus = "pending" | "running" | "done" | "failed" | "canceled";

/**
 * What runs the agent. "model" is the CLI for the configured agent model
 * ([claude].agent_model: Claude Code, or Codex for an OpenAI model). Any
 * other value names the integration that provides the engine (its manifest's
 * `agent_engine`, e.g. "grok-cli"); see src/integrations/engines.ts. An engine
 * whose integration has since been removed fails its run with a clear note.
 */
type AgentEngine = string;

/** The engine every agent ran on before engines existed. */
export const MODEL_ENGINE = "model";

export type Agent = {
  id: string;
  parentSessionKey: string;
  task: string;
  status: AgentStatus;
  pid: number | null;
  spawnedAt: number;
  finishedAt: number | null;
  sandboxPath: string;
  resultPath: string;
  logPath: string;
  exitCode: number | null;
  teamId: string | null;
  role: string | null;
  /** What it is for in a few words, for the person: shown on the website. */
  title: string | null;
  deliveredAt: number | null;
  /** Last time the runner saw its CLI produce output. */
  heartbeatAt: number | null;
  /** Why the run ended early (reaped, canceled), when it did. */
  stopReason: string | null;
  /** The CLI's own id for this agent's conversation: what a resume names. */
  cliSessionId: string | null;
  /** Times the run was started again after being cut off (agents/resume.ts). */
  resumeCount: number;
  /** When it was last started again. Its limits count from here. */
  resumedAt: number | null;
  /** Set by a runner stopped by a signal nobody settled the row for: a
   *  shutdown, a stop. The next daemon resumes it. */
  interruptedAt: number | null;
  engine: AgentEngine;
  /** Set while it waits for a place to run (agents/capacity.ts). Its status is
   *  `pending` meanwhile, so everything that asks whether work is still coming
   *  is right about it. */
  queuedAt: number | null;
  /** Set while it waits for a trigger to start it (agents/triggers.ts). It is
   *  in line too, and does not move up until this is cleared. */
  heldAt: number | null;
  /** A copy of the conversation that started it (agents/copy.ts). */
  copy: boolean;
  /** What the channel and the person call it. One of a kind in its job. */
  name: string | null;
  /** What it says it is doing, in a line. */
  statusLine: string | null;
  /** The post it handed its work in with; null until it has. */
  reportSeq: number | null;
};

/** When the daemon's reaper stops an agent. */
export type AgentLimits = {
  /** Never reached `running`: the runner did not start. */
  pendingStaleMs: number;
  /** Running with no CLI output for this long. */
  idleMs: number;
  /** Running this long, output or not. */
  maxRunMs: number;
};

/** What it takes to carry a Claude conversation on in a second process: its id,
 *  and the arguments its own process was started with (claude/worker-file.ts). */
export type ConversationCopy = { session: string; argv: string[]; cwd: string };

export type AgentInput = {
  parentSessionKey: string;
  task: string;
  /** The job it works on. Without one it gets a job of its own. */
  teamId?: string;
  name?: string;
  role?: string;
  title?: string;
  /** Default MODEL_ENGINE. */
  engine?: AgentEngine;
  /** Standing instructions beyond the task, kept in the agent's folder as
   *  brief.md (an engine's rules: who it works for, the skills tied to the
   *  task). A run started again after a restart reads the same file. */
  brief?: string;
  /** A conversation the CLI already has, to carry on with this task rather
   *  than start a new one: an earlier agent being given its next direction.
   *  Recorded as the row's cli_session_id. */
  continueSession?: string;
  /** On record, but not started: too many are running. */
  waiting?: boolean;
  /** On record, but not started until a trigger says so. */
  held?: boolean;
  /** Start from a copy of this conversation rather than from nothing. */
  copyOf?: ConversationCopy;
  /** Nobody is woken for it (Job.quiet). */
  quiet?: boolean;
};

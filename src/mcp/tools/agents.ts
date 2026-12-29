import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { isWaiting } from "../../agents/capacity.ts";
import { cancelAgent, spawnAgent, spawnTeam } from "../../agents/spawn.ts";
import { AgentStore } from "../../agents/store.ts";
import { TaskTitle } from "../../agents/title.ts";
import type { Agent } from "../../agents/types.ts";
import { listWork } from "../../background/work.ts";
import { isWithin, threadOf } from "../../sessions/key.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

/**
 * Sub-agent orchestration exposed to Edmund. Typical flow:
 *
 *   User: "research X and give me the top 5 sources"
 *   Edmund: send_message("on it, give me a minute")
 *         → spawn_agent("research X and list top 5 sources")  → returns id
 *         → (turn ends, user waits a bit and sends another message)
 *   Edmund: list_agents(status="done") → finds id
 *         → read_agent_result(id) → reformat into iMessage reply
 *
 * Each sub-agent runs as a detached model CLI with full MCP access but a
 * worker system prompt (no Edmund persona). Sub-agents write their result
 * to a per-agent file in `<parent-sandbox>/agents/<id>/result.md`.
 */

const HandoffInput = z.object({
  work_done: z
    .string()
    .min(10)
    .describe(
      "What has already been completed or decided in this turn. The agent picks up exactly from here — be concrete.",
    ),
  work_remaining: z
    .string()
    .min(10)
    .describe(
      "What still needs to happen. This becomes the agent's primary objective. Include the expected deliverable shape.",
    ),
  context: z
    .string()
    .optional()
    .describe(
      "Original user request, constraints, output format, or anything else the agent needs. Include what you'd normally put in a spawn_agent task string.",
    ),
  title: TaskTitle,
});

const SpawnInput = z.object({
  task: z
    .string()
    .min(10)
    .describe(
      "The task the sub-agent should complete. Be specific — it has no context from this conversation beyond what you write. Include goal, constraints, and what the deliverable should look like (e.g. 'list of 5 links with one-sentence summaries').",
    ),
  role: z
    .string()
    .optional()
    .describe(
      "Optional role tag (e.g. 'researcher', 'summarizer'). Useful when tracking teams; ignore for one-offs.",
    ),
  title: TaskTitle,
});

const ListInput = z.object({
  status: z
    .enum(["waiting", "running", "done", "failed", "canceled"])
    .optional()
    .describe("Only work in this state. Omit for everything from this conversation."),
});

const IdInput = z.object({
  id: z.string().describe("Agent id returned by spawn_agent."),
});

const TeamInput = z.object({
  members: z
    .array(
      z.object({
        role: z
          .string()
          .min(1)
          .describe("Short role name (e.g. 'scout', 'summarizer', 'verifier')."),
        task: z
          .string()
          .min(10)
          .describe(
            "Task for this member. Include goal, expected deliverable, and any handoff expectations. If this member reads from earlier members' output, mention the shared scratch dir and expected filenames.",
          ),
        title: TaskTitle,
      }),
    )
    .min(1)
    .describe(
      "Array of roles. Members run concurrently by default; use task wording for handoff ordering.",
    ),
});

const TeamIdInput = z.object({
  team_id: z.string().describe("Team id returned by spawn_team."),
});

export function agentTools(ctx: ToolContext): ToolDef[] {
  const dataDir = ctx.dataDir;
  let store: AgentStore | null = null;
  const getStore = () => {
    if (!store) store = new AgentStore(dataDir);
    return store;
  };

  return [
    {
      name: "handoff_current_work",
      description:
        "Mid-task preemption: you're partway through a long job and need to free this turn NOW. Concrete trigger: check_incoming() shows a queued follow-up AND your remaining work is >30s — hand off instead of making the user wait behind it. Also right when you realize a task is much longer than expected. Package up what you've done + what remains into a sub-agent, then end your turn to handle the queued message or new request. The agent continues exactly where you left off; Edmund gets a wake-up event when it finishes (do NOT poll for it). Typical flow: handoff_current_work(done, remaining) → send_message(ack to queued msg) → end turn with brief note to user. The sub-agent has no conversation memory — put ALL needed context into work_done + work_remaining + context: exact file paths, URLs already fetched, decisions made, and the output format you promised.",
      inputSchema: HandoffInput,
      handler: async (args) => {
        const taskLines = [
          "HANDOFF CONTEXT",
          "===============",
          "",
          "Work already completed before this handoff:",
          args.work_done,
          "",
          "Your job — pick up from here and complete:",
          args.work_remaining,
        ];
        if (args.context) {
          taskLines.push("", "Additional context from the original request:", args.context);
        }
        taskLines.push(
          "",
          "When you finish, produce a clean result. The parent session (Edmund) will be notified and relay your output to the user.",
        );
        const agent = spawnAgent(getStore(), dataDir, ctx.sandboxPath, {
          parentSessionKey: threadOf(ctx),
          task: taskLines.join("\n"),
          role: "handoff",
          title: args.title,
        });
        return text(
          [
            `handoff spawned: ${agent.id}`,
            ...(waitingLine([agent]) ? [waitingLine([agent])!] : []),
            `continuing: ${args.work_remaining.slice(0, 120)}`,
            ``,
            `Next: use send_message() to ack any queued follow-up, then end your turn.`,
            `Edmund wakes up when agent ${agent.id} finishes.`,
          ].join("\n"),
        );
      },
    },
    {
      name: "spawn_agent",
      description:
        "Fire off a sub-agent to do a long-running task in the background (research, deep summarization, multi-step analysis). Returns an agent id immediately — your turn stays responsive. The sub-agent has full MCP + skill access but no ability to text the user; it produces a result file you read later with `read_agent_result`. Use this when a task would blow past ~30 seconds of inline work or when you want to run multiple investigations in parallel. For quick lookups (one web fetch, one tool call), just do it inline.",
      inputSchema: SpawnInput,
      handler: async (args) => {
        const agent = spawnAgent(getStore(), dataDir, ctx.sandboxPath, {
          parentSessionKey: threadOf(ctx),
          task: args.task,
          role: args.role,
          title: args.title,
        });
        return text(
          [
            `spawned ${agent.id}`,
            waitingLine([agent]) ?? `status: ${agent.status}`,
            `task: ${agent.task}`,
            `result file: ${agent.resultPath}`,
            ``,
            `Do NOT poll — you'll be woken automatically with a completion event when it finishes. End your turn; read final output then with read_agent_result(${agent.id}). check_agent is only for when the user asks for a progress peek.`,
          ].join("\n"),
        );
      },
    },
    {
      name: "list_agents",
      description:
        "Everything you have running or finished in the background for THIS conversation, newest first: sub-agents and async tool jobs (images, video, audio, long fetches). Shows id, state, what it is for and age. Call when the user asks 'what are you working on?' or 'is it done yet?', or you suspect prior work completed.",
      inputSchema: ListInput,
      handler: async (args) => {
        const items = listWork(
          { agents: getStore(), jobs: ctx.bgJobs },
          { within: threadOf(ctx), state: args.status, limit: 20 },
        );
        if (items.length === 0) return text("nothing in the background for this conversation");
        const lines = items.map((w) => {
          const role = w.role ? ` role=${w.role}` : "";
          const team = w.teamId ? ` team=${w.teamId}` : "";
          const kind = w.kind === "tool" ? " tool job" : "";
          return `• ${w.id} [${w.state}]${kind}${role}${team} ${humanAge(Date.now() - w.startedAt)} ago — ${w.what.slice(0, 80)}`;
        });
        return text(lines.join("\n"));
      },
    },
    {
      name: "check_agent",
      description:
        "Get current status + last 1000 chars of the agent's log. Use to see if it's still making progress or stuck. Doesn't return the final result — use read_agent_result for that.",
      inputSchema: IdInput,
      handler: async (args) => {
        const agent = getStore().get(args.id);
        if (!agent) return text(`no such agent: ${args.id}`, true);
        if (!isWithin(agent.parentSessionKey, threadOf(ctx))) {
          return text(`agent ${args.id} belongs to a different conversation`, true);
        }
        const tail = readTail(agent.logPath, 1000);
        const age = humanAge(Date.now() - agent.spawnedAt);
        return text(
          [
            `id: ${agent.id}`,
            `status: ${isWaiting(agent) ? "waiting for a place to run" : agent.status}${agent.exitCode !== null ? ` exit=${agent.exitCode}` : ""}`,
            `task: ${agent.task}`,
            `age: ${age}`,
            agent.finishedAt
              ? `finished: ${humanAge(Date.now() - agent.finishedAt)} ago${agent.stopReason ? ` (${agent.stopReason})` : ""}`
              : isWaiting(agent)
                ? "not started yet: it starts by itself when one of the running agents finishes"
                : `running (pid ${agent.pid ?? "?"}), last output ${humanAge(Date.now() - (agent.heartbeatAt ?? agent.resumedAt ?? agent.spawnedAt))} ago${
                    agent.resumedAt
                      ? `. A restart cut this run off; it was started again ${humanAge(Date.now() - agent.resumedAt)} ago in the same conversation and is carrying on. Do not start it over`
                      : ""
                  }`,
            ``,
            `--- log tail ---`,
            tail,
          ].join("\n"),
        );
      },
    },
    {
      name: "read_agent_result",
      description:
        "Read the output of a finished sub-agent (status=done or failed). Errors if still pending/running. Failed agents may have partial output — still worth reading. The result is the agent's final assistant text — reformat it for the user; don't paste it raw.",
      inputSchema: IdInput,
      handler: async (args) => {
        const agent = getStore().get(args.id);
        if (!agent) return text(`no such agent: ${args.id}`, true);
        if (!isWithin(agent.parentSessionKey, threadOf(ctx))) {
          return text(`agent ${args.id} belongs to a different conversation`, true);
        }
        if (agent.status === "pending" || agent.status === "running") {
          return text(`agent ${args.id} is still ${agent.status}; result not ready yet`, true);
        }
        if (!existsSync(agent.resultPath)) {
          return text(
            `agent ${args.id} finished (${agent.status}) but result file missing at ${agent.resultPath}`,
            true,
          );
        }
        const body = readFileSync(agent.resultPath, "utf8");
        getStore().markDelivered(agent.id);
        const prefix =
          agent.status === "failed" ? "[agent failed — output below may be partial]\n\n" : "";
        return text(`${prefix}${body}`);
      },
    },
    {
      name: "cancel_agent",
      description:
        "Kill a running sub-agent. Use when the task is no longer needed or the agent is clearly stuck.",
      inputSchema: IdInput,
      handler: async (args) => {
        const agent = getStore().get(args.id);
        if (!agent) return text(`no such agent: ${args.id}`, true);
        if (!isWithin(agent.parentSessionKey, threadOf(ctx))) {
          return text(`agent ${args.id} belongs to a different conversation`, true);
        }
        // Settle first: the runner's SIGTERM handler then keeps the partial
        // result without reporting the agent as finished.
        if (!cancelAgent(getStore(), agent.id, "canceled by its parent")) {
          return text(`agent ${args.id} is ${getStore().get(agent.id)?.status}; nothing to cancel`);
        }
        return text(`canceled ${args.id}`);
      },
    },
    {
      name: "spawn_team",
      description:
        "Fire off a coordinated team of sub-agents. Use for multi-stage pipelines (scout + summarize + verify), parallel investigations, or when each step needs a different lens. Members share a scratch directory for handoffs. When ALL members finish, Edmund gets ONE wake-up event (not one per member). If a role's task depends on another role's output, state that in its task string and reference the shared scratch dir. See `skills/teams/` for pre-shaped team patterns.",
      inputSchema: TeamInput,
      handler: async (args) => {
        const result = spawnTeam(getStore(), dataDir, ctx.sandboxPath, threadOf(ctx), args.members);
        const lines = [
          `spawned team ${result.teamId} with ${result.agents.length} members:`,
          ...result.agents.map((a) => `  - ${a.role ?? "member"} → ${a.id}`),
          ``,
          `shared scratch: ${result.sharedDir}`,
          ...(waitingLine(result.agents) ? [waitingLine(result.agents)!] : []),
          ``,
          `Do NOT poll — when all members settle you'll be woken with ONE team-done event. End your turn; read results then with read_team_results. list_team is only for when the user asks for a progress peek.`,
        ];
        return text(lines.join("\n"));
      },
    },
    {
      name: "list_team",
      description:
        "Show the status of every member in a team. Use to see progress when the user asks 'is my research done yet?'.",
      inputSchema: TeamIdInput,
      handler: async (args) => {
        const members = getStore().listTeam(args.team_id);
        if (members.length === 0) return text(`no such team: ${args.team_id}`, true);
        if (!isWithin(members[0]!.parentSessionKey, threadOf(ctx))) {
          return text(`team ${args.team_id} belongs to a different conversation`, true);
        }
        const lines = members.map((m) => {
          const age = humanAge(Date.now() - m.spawnedAt);
          const exit = m.exitCode !== null ? ` exit=${m.exitCode}` : "";
          return `  ${m.role ?? "member"} [${isWaiting(m) ? "waiting" : m.status}${exit}] ${age} — ${m.task.slice(0, 80)}`;
        });
        return text([`team ${args.team_id}:`, ...lines].join("\n"));
      },
    },
    {
      name: "read_team_results",
      description:
        "Read all members' results at once. Returns role -> result text. Works even if only some members are done (missing members noted inline). Synthesize into one reply to the user; don't paste raw output.",
      inputSchema: TeamIdInput,
      handler: async (args) => {
        const members = getStore().listTeam(args.team_id);
        if (members.length === 0) return text(`no such team: ${args.team_id}`, true);
        if (!isWithin(members[0]!.parentSessionKey, threadOf(ctx))) {
          return text(`team ${args.team_id} belongs to a different conversation`, true);
        }
        const sections = members.map((m) => {
          const header = `=== ${m.role ?? "member"} (${m.id}) [${m.status}] ===`;
          if (m.status === "pending" || m.status === "running")
            return `${header}\n(not yet complete)`;
          const body = existsSync(m.resultPath)
            ? readFileSync(m.resultPath, "utf8")
            : "(result file missing)";
          const note =
            m.status === "failed" ? "[agent failed — output below may be partial]\n\n" : "";
          return `${header}\n${note}${body}`;
        });
        // Mark all as delivered on full read so Edmund doesn't re-relay later.
        for (const m of members)
          if (m.status === "done" && !m.deliveredAt) getStore().markDelivered(m.id);
        return text(sections.join("\n\n"));
      },
    },
    {
      name: "cancel_team",
      description: "Kill every running member of a team. Use when the collective work is obsolete.",
      inputSchema: TeamIdInput,
      handler: async (args) => {
        const members = getStore().listTeam(args.team_id);
        if (members.length === 0) return text(`no such team: ${args.team_id}`, true);
        if (!isWithin(members[0]!.parentSessionKey, threadOf(ctx))) {
          return text(`team ${args.team_id} belongs to a different conversation`, true);
        }
        let killed = 0;
        for (const m of members) {
          if (cancelAgent(getStore(), m.id, "canceled by its parent")) killed++;
        }
        return text(`canceled ${killed} member(s) of team ${args.team_id}`);
      },
    },
  ];
}

function text(body: string, isError = false) {
  return { content: [{ type: "text" as const, text: body }], isError };
}

function readTail(path: string, bytes: number): string {
  if (!existsSync(path)) return "(no log yet)";
  const full = readFileSync(path, "utf8");
  return full.length > bytes ? `...${full.slice(-bytes)}` : full;
}

function humanAge(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}

/** What the model is told when some of what it asked for has not started. */
function waitingLine(agents: Agent[]): string | null {
  const n = agents.filter(isWaiting).length;
  if (n === 0) return null;
  const who = agents.length === 1 ? "it is" : `${n} of ${agents.length} are`;
  return `waiting: as many agents as may run at once are running, so ${who} in line and will start by ${agents.length === 1 ? "itself" : "themselves"}. Do not spawn again.`;
}

import { resolve } from "node:path";
import { withAgentHeartbeat } from "../agents/keep-alive.ts";
import type { ToolContext } from "../mcp/context.ts";
import { isSubagentSession, threadOf } from "../sessions/key.ts";
import { BG_EXECUTORS } from "./registry.ts";
import { spawnBgJob } from "./spawn.ts";

/**
 * Shared dispatch logic for MCP tool handlers that support async mode.
 *
 * When `args.async === true`: spawn a detached runner and return immediately
 * with a job id. The runner fires a cron wake-up when done — model is
 * invoked again with the result path in the envelope.
 *
 * Otherwise, and always for a sub-agent: call the registered executor inline
 * and return the summary synchronously. Handlers that need a special inline
 * format (e.g. text only, no path) can skip this and call the executor
 * directly.
 */

export async function dispatchOrRun(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  // A sub-agent has no session to wake: its job's wake-up went to an
  // `agent:` key the cron fire skips (262 since May, 67 of 152 jobs in the
  // last 14 days), and the agent polled check_bg_job instead. It is already
  // running in the background, so it runs the tool inline and gets the
  // result now. Every one of its 262 jobs finished within 62 seconds.
  const subagent = isSubagentSession(ctx.sessionKey);
  if (args.async === true && !subagent) {
    try {
      const job = spawnBgJob({
        store: ctx.bgJobs,
        crons: ctx.cron,
        dataDir: ctx.dataDir,
        sessionKey: threadOf(ctx),
        sandboxPath: ctx.sandboxPath,
        toolName,
        args,
        configPath: process.env.EDMUND_CONFIG_PATH ?? resolve("./config.toml"),
      });
      return {
        content: [
          {
            type: "text",
            text: [
              `Background job started: ${job.id}`,
              `Tool: ${toolName}`,
              ``,
              `This runs in the background — your session is no longer blocked. You'll be woken up automatically when it completes, and the result will be in that wake-up envelope. End your turn now so the user can keep messaging.`,
              ``,
              `Check status: check_bg_job("${job.id}")`,
            ].join("\n"),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `Failed to start background job: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }

  // Inline run via the same executor
  const executor = BG_EXECUTORS[toolName];
  if (!executor) {
    return {
      content: [{ type: "text", text: `Tool ${toolName} has no executor registered` }],
      isError: true,
    };
  }
  try {
    // A sub-agent prints nothing while this runs; keep its reaper heartbeat.
    const result = await withAgentHeartbeat(ctx.sessionKey, ctx.dataDir, () =>
      executor(args, {
        config: ctx.config,
        sandboxPath: ctx.sandboxPath,
        sessionKey: ctx.sessionKey,
        dataDir: ctx.dataDir,
      }),
    );
    const note =
      args.async === true
        ? "(Ran inline: a sub-agent has no session to wake, so async does not apply here.)\n\n"
        : "";
    return { content: [{ type: "text", text: `${note}${result.summary}` }] };
  } catch (err) {
    return {
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    };
  }
}

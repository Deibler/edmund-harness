import { z } from "zod";
import { type SessionKey, chatIdFromKey, isDmSession, threadOf } from "../../sessions/key.ts";
import { REPO_ROOT, preflightBoot, requestRestart } from "../../util/daemon-restart.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef, ToolResult } from "./types.ts";

/**
 * Restarting the daemon from a turn (util/daemon-restart.ts).
 *
 * Only the operator's own conversation has it: that is where the assistant
 * is asked to change its code, and a restart takes every conversation down
 * for the seconds it lasts.
 */

const RestartInput = z.object({
  reason: z
    .string()
    .min(3)
    .describe(
      "Why, in a few words: what the restart loads or fixes. The operator is shown this if the restart fails.",
    ),
  max_wait_minutes: z
    .number()
    .int()
    .min(1)
    .max(240)
    .optional()
    .describe(
      "Give up if no quiet moment comes within this many minutes. Default 60. Nothing is restarted when it gives up.",
    ),
});

const text = (body: string, isError = false): ToolResult => ({
  content: [{ type: "text", text: body }],
  ...(isError ? { isError: true } : {}),
});

const digits = (handle: string) => handle.replace(/[^\d+]/g, "");

/** The DM with the operator the alerts go to, and nobody else's. */
export function isOperatorConversation(ctx: Pick<ToolContext, "config" | "sessionKey">): boolean {
  const operator = ctx.config.alerts.operator_handle.trim();
  if (!operator) return false;
  const key = ctx.sessionKey as SessionKey;
  if (!isDmSession(key)) return false;
  const chat = chatIdFromKey(key);
  return chat === operator || (digits(chat).length >= 8 && digits(chat) === digits(operator));
}

export function daemonTools(
  ctx: ToolContext,
  deps: { preflight?: typeof preflightBoot } = {},
): ToolDef[] {
  if (!isOperatorConversation(ctx)) return [];
  const preflight = deps.preflight ?? preflightBoot;
  return [
    {
      name: "restart_daemon",
      description:
        "Restart the daemon, the process that runs you, to load code or config that changed on disk. This is the only way to restart it: never `launchctl`, `edmund restart` or a script of your own, which restart without checking (on 2026-11-26 one left the daemon down with nobody told). What it does: (1) Right now it checks that the next start would succeed, by loading every module and running the boot checks without starting anything. If that fails you get the error back and nothing is restarted. (2) The restart then waits until no conversation or call is running, this turn included, so finish and send your reply. It is checked once more at that moment. (3) A separate process restarts the daemon and waits for it. When the daemon is back, this chat gets a note saying how long it took, and that is when to check your change works. If it does not come back, the operator is texted the error. Do not schedule a reminder to check on it: the note comes on its own.",
      inputSchema: RestartInput,
      handler: async (args) => {
        const check = await preflight(REPO_ROOT);
        if (!check.ok) {
          return text(
            `NOT restarted. The next start would fail: ${check.detail}\n\nThe daemon is still running the code it had, so nothing is down. Fix this, then call restart_daemon again.`,
            true,
          );
        }
        const { request, alreadyWaiting } = requestRestart(ctx.dataDir, {
          reason: args.reason,
          sessionKey: threadOf(ctx),
          maxWaitMs: (args.max_wait_minutes ?? 60) * 60_000,
        });
        if (alreadyWaiting) {
          const ago = Math.max(0, Math.round((Date.now() - request.requestedAtMs) / 1000));
          return text(
            `A restart is already waiting (asked ${ago} s ago: ${request.reason}). It loads whatever is on disk when it runs, your latest change included. Nothing more to do.`,
          );
        }
        return text(
          `Restart scheduled (${request.id}). The next start was checked just now and passes (${check.ms} ms). It happens once no conversation or call has been running for 15 s, this turn included, so finish and send your reply now. A note arrives in this chat when the daemon is back. If it does not come back, the operator is texted. Do not restart it any other way in the meantime.`,
        );
      },
    },
  ];
}

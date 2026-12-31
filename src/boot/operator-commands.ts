import { exec } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { deliverReply } from "../channels/deliver.ts";
import type { Config } from "../config/config.ts";
import type { InboundMessage } from "../imessage/types.ts";
import type { EchoCache } from "../sessions/echo-cache.ts";
import { type SessionKey, chatIdFromKey, normalizeHandle } from "../sessions/key.ts";
import { REPO_ROOT } from "../util/daemon-restart.ts";
import { log } from "../util/log.ts";
import type { WatchRuntime } from "../watch/runtime.ts";

const execAsync = promisify(exec);

/**
 * A text the operator means for the harness and not for the assistant. It is
 * acted on here and never becomes a turn: an answer to a security alert (OK,
 * UNDO, LOCKDOWN) has to work when the model is the thing that went wrong.
 * True when the message was one.
 */
export function operatorCommand(
  key: SessionKey,
  msg: InboundMessage,
  d: { config: Config; echoes: EchoCache; watchRuntime: WatchRuntime },
): boolean {
  const { config, echoes, watchRuntime } = d;
  const forWatch = msg.isGroup ? null : watchRuntime.operatorSaid(key, msg.text);
  if (forWatch) {
    log.info("watch", "the operator answered the watch", { session: key });
    void (async () => {
      let text: string;
      try {
        text = await forWatch();
      } catch (err) {
        text = `That did not work: ${(err as Error).message}`;
      }
      await deliverReply(
        // Pinned: an unpinned DM send resolves to note-to-self.
        { to: chatIdFromKey(key), isGroup: false, text, chatGuid: msg.chatGuid },
        config,
        echoes,
      ).catch(() => {});
    })();
    return true;
  }

  // On-demand Cloudflare dashboard tunnel trigger for the operator DM
  if (!msg.isGroup && msg.fromHandle && config.alerts.operator_handle) {
    const normSender = normalizeHandle(msg.fromHandle);
    const normOperator = normalizeHandle(config.alerts.operator_handle);
    if (normSender === normOperator && msg.text.trim().toLowerCase() === "harness") {
      console.log(`[harness-trigger] operator requested dashboard tunnel`);
      void (async () => {
        try {
          await deliverReply(
            {
              to: chatIdFromKey(key),
              isGroup: false,
              text: "Bringing up mobile dashboard tunnel...",
              // Pinned: an unpinned DM send resolves to note-to-self.
              chatGuid: msg.chatGuid,
            },
            config,
            echoes,
          );

          const scriptPath = join(REPO_ROOT, "scripts/dashboard-tunnel.sh");
          const { stdout } = await execAsync(`bash ${scriptPath} up`);
          const url = stdout.trim();

          if (url?.startsWith("https://")) {
            await deliverReply(
              {
                to: chatIdFromKey(key),
                isGroup: false,
                text: `Dashboard is live at:\n\n${url}\n\nThis tunnel will expire in 4 hours. Use your dashboard PIN to log in.`,
                // Pinned: an unpinned DM send resolves to note-to-self.
                chatGuid: msg.chatGuid,
              },
              config,
              echoes,
            );
          } else {
            throw new Error(url || "No URL returned");
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error(`[harness-trigger] failed to bring up tunnel:`, err);
          await deliverReply(
            {
              to: chatIdFromKey(key),
              isGroup: false,
              text: `Failed to bring up dashboard tunnel: ${errMsg}`,
              // Pinned: an unpinned DM send resolves to note-to-self.
              chatGuid: msg.chatGuid,
            },
            config,
            echoes,
          );
        }
      })();

      return true;
    }
  }
  return false;
}

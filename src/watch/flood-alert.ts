import type { OperatorAlert } from "../alerts/operator-alert.ts";
import { ChannelTail } from "../util/log-files.ts";
import { log } from "../util/log.ts";

/**
 * Tells the operator that somebody is flooding a server here. A scan is the
 * internet's weather and is only recorded, and a login being guessed at is
 * the security watch's to review and block (inbound-watch.ts). The servers
 * that see a flood are other processes, so it is read from the record they
 * leave. Returns the check, to be run now and then.
 *
 * One text for all of them within the alert window, and not one for each
 * address: anybody can have as many addresses as they like.
 */
export function floodAlert(
  logsDir: string,
  alert: Pick<OperatorAlert, "sendText">,
  now: () => number = Date.now,
): () => void {
  const record = new ChannelTail(logsDir, "security", now());
  return () => {
    const flood = record.read(now()).find((r) => r.tag === "inbound" && r.fields?.kind === "flood");
    if (!flood) return;
    alert
      .sendText({
        category: "inbound-flood",
        signature: "flood",
        text: `⚠️ Somebody is flooding a server here: ${flood.msg}. Others doing the same in the next while are only logged (edmund logs security).`,
      })
      .catch((err: Error) =>
        log.warn("watch", "could not text the operator", { err: err.message }),
      );
  };
}

import type { Config } from "../../../src/config/config.ts";
import { resolveTwilioCreds } from "../../../src/sms/creds.ts";
import { type SmsChannelDelivery, createSmsSender } from "../../../src/sms/sender.ts";
import type { SmsStore } from "../../../src/sms/store.ts";

export type SmsSendFn = (args: {
  chatGuid: string;
  isGroup: boolean;
  text: string;
}) => Promise<SmsChannelDelivery>;

/**
 * The text-message line's sender for the dashboard: the same one the daemon
 * and the tools build (consent, segmenting, the ledger, the transcript),
 * made on first use from the environment's credentials. One per process, so
 * the Texts page and a session's "send as assistant" share it. Resolves to
 * null when the line is off or the credentials are not there.
 */
export function lazySmsSender(
  config: Config,
  store: SmsStore | null,
): () => Promise<SmsSendFn | null> {
  let once: Promise<SmsSendFn | null> | null = null;
  return () => {
    once ??= (async () => {
      if (!store || !config.sms.from) return null;
      const resolved = await resolveTwilioCreds();
      if (!resolved) return null;
      return createSmsSender({
        config,
        creds: resolved.creds,
        ownNumber: config.sms.from,
        store,
        statusCallbackUrl: config.sms.public_base_url
          ? `${config.sms.public_base_url.replace(/\/+$/, "")}/sms/status`
          : undefined,
      }).deliver;
    })();
    return once;
  };
}

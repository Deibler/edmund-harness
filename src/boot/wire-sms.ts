import { readFileSync } from "node:fs";
import type { OperatorAlert } from "../alerts/operator-alert.ts";
import { setSmsDeliverer } from "../channels/deliver.ts";
import type { Deps } from "../channels/deps.ts";
import type { SessionPipeline } from "../channels/pipeline.ts";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import type { StateStore } from "../sessions/store.ts";
import { createSmsChannel } from "../sms/channel.ts";
import { resolveTwilioCreds } from "../sms/creds.ts";
import { startSmsServer } from "../sms/server.ts";
import { ensureTwilioWebhooks } from "../sms/twilio-config.ts";
import { every, guarded } from "../util/every.ts";

/**
 * The SMS channel, through Twilio.
 *
 * Inert unless [sms].enabled — no routes, no deliverer, no store. The
 * channel is the mirror pattern for a second time: synthetic inbounds on
 * the shared pipeline, a deliverer registered with channels/deliver.ts,
 * and history/roster provided to the envelope through deps.sms. Inbound
 * arrives only via the daemon's loopback webhook listener behind the named
 * Cloudflare tunnel, and every request is signature-validated before it is
 * believed. See src/sms/channel.ts for the routing truths.
 */
export async function wireSms(d: {
  config: Config;
  state: StateStore;
  contacts: ContactBook;
  crons: CronStore;
  alert: OperatorAlert;
  pipeline: SessionPipeline;
  /** Called once the channel is up and before it takes a message: who else reads its transcript. */
  attach: (
    providers: NonNullable<Deps["sms"]>,
    firstInboundAfter: (id: string, sinceMs: number) => number | null,
  ) => void;
}): Promise<{ stop: () => void } | null> {
  const { config, state, contacts, crons, alert, pipeline, attach } = d;
  if (!config.sms.enabled) return null;
  const resolved = await resolveTwilioCreds();
  if (!resolved) {
    console.warn("[sms] enabled but Twilio credentials unresolved — channel not started");
    return null;
  }
  if (!config.sms.from) {
    console.warn("[sms] enabled but sms.from (our E.164) is unset — channel not started");
    return null;
  }
  const smsChannel = createSmsChannel({
    config,
    creds: resolved.creds,
    pipeline,
    dataDir: config.paths.data_dir,
    ownNumber: config.sms.from,
    // "Known" = the operator can put a name to the number, via config
    // contacts or the macOS address book. The admission gate when no
    // explicit allowlist is configured.
    isKnownSender: (h) => contacts.displayName(h) !== null,
    describeSender: (h) => contacts.label(h),
    // A held text is reported in the operator's own conversation, as a
    // system event the assistant answers: it says who texted and can be
    // told to let them in. With no such conversation the alert path
    // carries the bare fact instead.
    notifyOperator: (text) => {
      const operator = config.alerts.operator_handle.trim();
      const key = operator ? `imessage:dm:${contacts.canon(operator)}` : null;
      if (key && state.getSession(key)) {
        crons.create({
          sessionKey: key,
          systemEvent: text,
          schedule: { kind: "once", atMs: Date.now() },
          gracePeriodMs: null,
        });
        return;
      }
      void alert.notify({
        category: "sms-held",
        error: "A text to the SMS line was held: the sender is not admitted. `edmund logs` has it.",
      });
    },
    statusCallbackUrl: config.sms.public_base_url
      ? `${config.sms.public_base_url.replace(/\/+$/, "")}/sms/status`
      : undefined,
  });
  setSmsDeliverer(smsChannel.deliverer);
  attach(smsChannel.depsProviders, (id, sinceMs) =>
    smsChannel.store.firstInboundAfter(id, sinceMs),
  );
  // Public origin resolution: an explicit public_base_url (a stable named
  // tunnel, someday) wins; otherwise the quick-tunnel URL file written by
  // run-sms-tunnel.sh is read PER REQUEST, because that hostname rotates
  // on every tunnel restart and a boot-time snapshot would go stale.
  const tunnelUrlFile = `${config.paths.data_dir}/run/sms-tunnel-url`;
  const publicBase = (): string | null => {
    if (config.sms.public_base_url) return config.sms.public_base_url;
    try {
      const url = readFileSync(tunnelUrlFile, "utf8").trim();
      return url.startsWith("https://") ? url : null;
    } catch {
      return null;
    }
  };
  // Self-healing: whenever the tunnel URL changes (boot, churn, restart),
  // re-point Twilio's Conversations webhook at it. ensureTwilioWebhooks
  // memoizes the applied URL, so the interval is a cheap file read.
  const repoint = async () => {
    const base = publicBase();
    if (base)
      await ensureTwilioWebhooks({
        creds: resolved.creds,
        publicBase: base,
        number: config.sms.from!,
      });
  };
  guarded("repoint the SMS webhook", repoint)();
  const smsRepointInterval = every(60_000, "repoint the SMS webhook", () => repoint());
  // Cost reconciliation: sweep Twilio's billing records for posted prices
  // and fan-out children, true-up the sms ledger, forward actuals to
  // spend.db, and say where spend stands. 15 min matches how slowly
  // Twilio posts prices; the boot run backfills anything missed while
  // the daemon was down.
  const smsReconcile = async () => {
    const { reconcileSmsCosts } = await import("../sms/costs.ts");
    const r = await reconcileSmsCosts({
      creds: resolved.creds,
      store: smsChannel.store,
      dataDir: config.paths.data_dir,
      ownNumber: config.sms.from!,
    });
    if (!r) return;
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const day = smsChannel.store.spendSummary(midnight.getTime());
    const unrec = day.unreconciled ? `, ${day.unreconciled} awaiting posted price` : "";
    const found = r.discovered ? ` — discovered ${r.discovered} fan-out/out-of-band` : "";
    console.log(
      `[sms] spend today: $${day.totalUsd.toFixed(4)} (${day.inCount} in / ${day.outCount} out${unrec})${found}`,
    );
  };
  guarded("reconcile SMS costs", smsReconcile)();
  const smsReconcileInterval = every(15 * 60_000, "reconcile SMS costs", () => smsReconcile());
  const smsServer = startSmsServer({
    port: config.sms.webhook_port,
    authToken: resolved.webhookAuthToken,
    publicBaseUrl: publicBase,
    onConversationMessage: smsChannel.onMessageAdded,
    onStatus: (p) => {
      const st = p.MessageStatus ?? p.SmsStatus ?? "?";
      // "sent" is a claim; these two are the truth arriving later.
      if (st === "undelivered" || st === "failed") {
        console.warn(
          `[sms] delivery failed sid=${p.MessageSid} status=${st} code=${p.ErrorCode ?? "?"}`,
        );
      }
    },
  });
  return {
    stop: () => {
      clearInterval(smsReconcileInterval);
      clearInterval(smsRepointInterval);
      setSmsDeliverer(null);
      smsServer.stop();
      smsChannel.stop();
      smsChannel.store.close();
    },
  };
}

import type { OperatorAlert } from "../alerts/operator-alert.ts";
import type { Config } from "../config/config.ts";
import { every } from "../util/every.ts";
import { log } from "../util/log.ts";
import { creditsLiability } from "./liability.ts";
import { CreditStore } from "./store.ts";

/**
 * The daemon's side of generation credits: once a day, read the OpenRouter
 * account and every wallet and alert the operator when the account cannot
 * cover what people have paid for. Nothing else runs on a timer — balances
 * and payments are read live when a page opens or a generation starts
 * (sync.ts), so there is no queue to sweep.
 *
 * Inert unless [credits].enabled.
 */
export function startCreditsMaintenance(p: {
  config: Config;
  alert: OperatorAlert;
  liabilityMs?: number;
}): { stop: () => void; liability: () => Promise<void> } {
  if (!p.config.credits.enabled) return { stop() {}, liability: async () => {} };

  const store = new CreditStore(p.config.paths.data_dir);

  const liability = async () => {
    try {
      const l = await creditsLiability({ store, houseKey: p.config.keys.openrouter });
      log.info("credits", "liability", {
        account: l.accountRemainingUsd,
        outstanding: l.outstandingUsd,
        wallets: l.wallets,
        read: l.walletsRead,
      });
      if (l.short) {
        // The amounts are context, not part of the error: in the signature
        // they made every reading a new alert, and the check runs at every
        // boot (31 of these in the ten days to 2026-12-05). Once a day is
        // enough for a condition that stands until someone tops up.
        void p.alert.notify({
          category: "credits account short",
          error:
            "The OpenRouter account holds less than people's wallets — add account credit before someone who paid gets a 402",
          context: {
            account_usd: l.accountRemainingUsd?.toFixed(2) ?? "unknown",
            wallets_usd: l.outstandingUsd.toFixed(2),
          },
          everyMs: 24 * 3_600_000,
        });
      }
    } catch (err) {
      log.error("credits", "liability check failed", { err: String(err) });
    }
  };

  const timer = every(p.liabilityMs ?? 24 * 3_600_000, "add up credit owed", () => liability());
  timer.unref?.();
  const kick = setTimeout(() => void liability(), 5 * 60_000);
  kick.unref?.();

  return {
    liability,
    stop() {
      clearInterval(timer);
      clearTimeout(kick);
      try {
        store.close();
      } catch {}
    },
  };
}

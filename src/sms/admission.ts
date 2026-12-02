import type { Config } from "../config/config.ts";
import { normalizeHandle } from "../sessions/key.ts";
import type { SmsStore } from "./store.ts";

/**
 * Who may text the line.
 *
 * SMS sessions do not pass through the iMessage gate (`shouldAccept`) or the
 * guest tiers, so this is the whole door. In order:
 *
 *  1. An explicit `[sms].allowlist` is the whole answer when it has entries.
 *  2. Someone the operator can put a name to (config contacts, the address
 *     book).
 *  3. Someone the line already has a tie to: the assistant texted them first,
 *     or the operator let them in (`sms_admitted`).
 *  4. Someone in a group text on this line with a person from 2. The
 *     assistant already answers them there, at the same tier.
 *  5. Anyone at all, when `allow_unknown_senders` was switched on.
 *
 * Until 2026-12-02 the rule was 1, 2 and 5 alone. The assistant texted a
 * person who was in a group text with the operator and his mother, and her
 * seven replies over ten days were dropped with an info line in the log: she
 * was in nobody's address book. A name learned in conversation still opens
 * nothing (`ContactBook.label`): it is something a group member said.
 */
type AdmissionWhy = "allowlist" | "known" | "admitted" | "shared-group" | "open";

export type Admission = { admitted: true; why: AdmissionWhy } | { admitted: false };

export type AdmissionDeps = {
  sms: Pick<Config["sms"], "allowlist" | "allow_unknown_senders">;
  store: Pick<SmsStore, "admission" | "groupMates">;
  isKnownSender?: (handle: string) => boolean;
};

export function admitSmsSender(rawHandle: string, deps: AdmissionDeps): Admission {
  const handle = normalizeHandle(rawHandle);
  const { sms, store } = deps;
  if (sms.allowlist.length > 0) {
    return sms.allowlist.map(normalizeHandle).includes(handle)
      ? { admitted: true, why: "allowlist" }
      : { admitted: false };
  }
  const known = (h: string): boolean => deps.isKnownSender?.(h) === true;
  if (known(handle)) return { admitted: true, why: "known" };
  if (store.admission(handle)) return { admitted: true, why: "admitted" };
  if (store.groupMates(handle).some(known)) return { admitted: true, why: "shared-group" };
  if (sms.allow_unknown_senders) return { admitted: true, why: "open" };
  return { admitted: false };
}

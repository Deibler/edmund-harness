import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Config } from "../config/config.ts";
import { snoozeActive } from "../ghost/prefs.ts";
import type { ChatDb } from "../imessage/db.ts";
import { getGroupParticipants } from "../imessage/participants.ts";
import { hostAccess } from "../security/policy.ts";
import { ContactBook } from "../sessions/contacts.ts";
import { chatIdFromKey, isGroupSession, isSmsSession, normalizeHandle } from "../sessions/key.ts";
import type { Ideation } from "./store.ts";

/** Called when building the story and again when the link can leave the chat. */
export function editionAllowed(config: Config, book: ContactBook, key: string) {
  if (
    hostAccess(config) !== "full" ||
    !config.ideation.enabled ||
    (isSmsSession(key) && !config.sms.enabled)
  )
    return false;
  const id = chatIdFromKey(key);
  const people = config.ideation.people;
  if (isGroupSession(key)) {
    const allowed = isSmsSession(key)
      ? /^CH[a-zA-Z0-9]+$/.test(id)
      : config.allowlist.groups.includes(id) ||
        (!config.allowlist.groups.length && config.security?.open_group_allowlist === true);
    return allowed && people.some((p) => p === "*" || p === key || p === id);
  }
  const canon = book.canon(id);
  const allowed =
    (!config.allowlist.dm.length && config.security?.open_dm_allowlist === true) ||
    config.allowlist.dm.some((h) => book.canon(h) === canon);
  return allowed && people.some((p) => p === "*" || book.canon(p) === canon);
}

/** A temporary outreach pause affects delivery. It does not erase a
 * conversation from the annual roster or prevent private drafting. */
export function editionPreferences(db: Database, key: string, now: number) {
  const prefs = db
    .query<
      {
        enabled: number;
        disabled_at_ms: number | null;
        disabled_reason: string | null;
        snooze_until_ms: number | null;
        snooze_set_at_ms: number | null;
        last_inbound_ms: number;
      },
      [string]
    >(
      `SELECT p.enabled,p.disabled_at_ms,p.disabled_reason,p.snooze_until_ms,p.snooze_set_at_ms,s.last_inbound_ms
       FROM brown_nose_prefs p JOIN sessions s USING(session_key) WHERE p.session_key=?`,
    )
    .get(key);
  const defaultGroup =
    isGroupSession(key) && prefs?.disabled_at_ms == null && prefs?.disabled_reason == null;
  if (prefs && !prefs.enabled && !defaultGroup) throw new Error("This conversation is off.");
  const paused =
    prefs &&
    snoozeActive(
      { snoozeUntilMs: prefs.snooze_until_ms, snoozeSetAtMs: prefs.snooze_set_at_ms },
      prefs.last_inbound_ms,
      now,
    );
  return { proactive: !!prefs?.enabled, snoozeUntilMs: paused ? prefs.snooze_until_ms : null };
}

export class DeliveryPaused extends Error {}

/** Freeze a reviewed page's audience. No participant addresses go into the page. */
export function editionAudience(
  dataDir: string,
  key: string,
  chat?: ChatDb,
  mode: "draft" | "reply" | "direct" = "reply",
) {
  const state = new Database(join(dataDir, "db", "state.db"), { readonly: true });
  try {
    const prefs = editionPreferences(state, key, Date.now());
    if (mode !== "draft" && prefs.snoozeUntilMs)
      throw new DeliveryPaused("Delivery is paused for this chat. You can still prepare a draft.");
    if (mode === "direct" && !prefs.proactive) throw new Error("Proactive delivery is off.");
    if (!state.query("SELECT 1 FROM sessions WHERE session_key=?").get(key))
      throw new Error("The conversation is no longer available.");
    const id = chatIdFromKey(key);
    let members = [id];
    if (isGroupSession(key)) {
      members = isSmsSession(key)
        ? state
            .query<{ handle: string }, [string]>(
              "SELECT handle FROM sms_group_members WHERE conversation_sid=?",
            )
            .all(id)
            .map((m) => m.handle)
        : chat
          ? getGroupParticipants(chat, id)
          : [];
      if (!members.length) throw new Error("Cannot confirm the group members.");
    }
    if (
      isSmsSession(key) &&
      state
        .query(
          "SELECT 1 FROM sms_consent WHERE opted_out=1 AND handle IN (SELECT value FROM json_each(?))",
        )
        .get(JSON.stringify(members))
    )
      throw new Error("This chat opted out.");
    return createHash("sha256")
      .update(JSON.stringify([key, ...members.map(normalizeHandle).sort()]))
      .digest("hex");
  } finally {
    state.close();
  }
}

export function isEdition(page: Ideation) {
  return /^wrapped-\d{4}$/.test(page.threadKey) && page.brief.startsWith("edition/");
}

export function audienceMatches(page: Ideation, config: Config, chat?: ChatDb, direct = false) {
  if (!isEdition(page)) return !isGroupSession(page.sessionKey);
  try {
    if (
      (direct && !config.brown_nose.enabled) ||
      !editionAllowed(config, new ContactBook(config.contacts), page.sessionKey)
    )
      return false;
    return (
      page.brief ===
      `edition/${editionAudience(config.paths.data_dir, page.sessionKey, chat, direct ? "direct" : "reply")}`
    );
  } catch {
    return false;
  }
}

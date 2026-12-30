import type { Config } from "../config/config.ts";
import { isAllowlistedDm, isRegisteredGroup } from "../gating/allowlist.ts";
import { tierForSessionKey } from "../security/policy.ts";
import { isLockedDown } from "../security/watch/state.ts";
import { isBlocked } from "../sessions/blocked.ts";
import { chatIdFromKey, isDmSession, isGroupSession } from "../sessions/key.ts";

/**
 * Why a conversation may not be opened on the website. `off` is the site and
 * not the person: it may be back in a minute, so nobody's sign-ins end for it.
 * Nor for `blocked`, which takes nothing away that an unblock would have to
 * give back. The other two end them.
 */
export type Refusal = "off" | "blocked" | "lockdown" | "person";

/**
 * Whether a conversation may be opened on the website, and if not, why: an
 * iMessage DM of someone in the allowed tiers may, while there is no lockdown.
 * A group is no one person's to open, a guest's access is a campaign's to end,
 * and the SMS line is its own place.
 *
 * Asked again on every message and every page. The site asks with the config
 * as it is now (`dashboard/server/chat/site.ts`), so taking someone off the
 * allowlist or out of a tier closes the site to them without a restart.
 */
export function websiteRefusal(config: Config, sessionKey: string): Refusal | null {
  const shut = shutToAll(config);
  if (shut) return shut;
  if (isBlocked(sessionKey)) return "blocked";
  if (!isDmSession(sessionKey) || !sessionKey.startsWith("imessage:dm:")) return "person";
  if (!isAllowlistedDm(chatIdFromKey(sessionKey), config)) return "person";
  const tier = tierForSessionKey(config, sessionKey);
  return (config.webchat.tiers as readonly string[]).includes(tier) ? null : "person";
}

function shutToAll(config: Config): Refusal | null {
  if (!config.webchat?.enabled) return "off";
  const dataDir = config.paths?.data_dir;
  return dataDir && isLockedDown(dataDir) ? "lockdown" : null;
}

/**
 * The same for the page of a group, where anyone in it may see what Edmund is
 * doing for it and nothing else. Asked apart, so that no answer about a person
 * ever lets a group in where a conversation is: to `websiteRefusal` a group is
 * always refused. `person` is a group he does not answer in, or any other
 * kind of conversation.
 */
export function groupRefusal(config: Config, sessionKey: string): Refusal | null {
  const shut = shutToAll(config);
  if (shut) return shut;
  if (!config.webchat.groups) return "off";
  // `;+;` is a group on iMessage's own line: one on the SMS line is `sms:…`.
  const guid = chatIdFromKey(sessionKey);
  const isGroup = isGroupSession(sessionKey) && guid.includes(";+;");
  return isGroup && isRegisteredGroup(guid, config) ? null : "person";
}

export const mayShowGroup = (config: Config, sessionKey: string): boolean =>
  groupRefusal(config, sessionKey) === null;

export const mayUseWebsite = (config: Config, sessionKey: string): boolean =>
  websiteRefusal(config, sessionKey) === null;

const parsed = (address: string | undefined): URL | null => {
  try {
    return new URL(address?.trim() ?? "");
  } catch {
    return null;
  }
};

/**
 * The site's origin without a trailing slash, or null when it is not an
 * address the site may use: https (or this machine), and a hostname nothing
 * else here is served on. The other hosts serve pages the assistant builds,
 * and a script in one of those would share an origin with the conversation.
 */
export function siteOrigin(config: Config): string | null {
  const url = parsed(config.webchat?.origin);
  if (!url) return null;
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return url.origin;
  const taken = [config.dashboard?.external_url, config.shelf?.origin, config.sms?.public_base_url]
    .map((address) => parsed(address)?.hostname)
    .includes(url.hostname);
  return url.protocol === "https:" && !taken ? url.origin : null;
}

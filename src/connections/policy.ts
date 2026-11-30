import type { Config } from "../config/config.ts";
import { publicBaseUrl } from "../portal/token.ts";
import { netFor } from "./net.ts";
import type { OAuthDeps } from "./oauth.ts";
import type { ConnectionStore } from "./store.ts";

/**
 * Who may connect a server of their own, read from [connections].
 *
 * A connection is one person's login, so it belongs to a conversation with
 * one person in it: an iMessage or SMS DM. A group has no single person whose
 * account it would be, and a guest gets nothing but the harness's own tools.
 * A config without the section (dozens of tests build one by hand) allows
 * nothing.
 */

/** The path on the public address that a sign-in returns to. Registered with
 *  every server a person connects, so it never changes. */
const CALLBACK_PATH = "/connect/callback";

export const isPersonalSession = (sessionKey: string) => /^(?:imessage|sms):dm:/.test(sessionKey);

export function mayConnect(config: Config, tier: string, sessionKey: string): boolean {
  const c = config.connections;
  if (!c?.enabled) return false;
  if (!isPersonalSession(sessionKey)) return false;
  return (c.tiers as string[]).includes(tier);
}

export const allowsPrivateHosts = (config: Config) =>
  config.connections?.allow_private_hosts === true;

/** The assistant's name as a person reads it on a server's consent page. */
export function appNameOf(config: Config): string {
  const name = config.identity?.names?.[0]?.trim() || "assistant";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The public address, when it is one a sign-in can return to: https, since
 * no authorization server sends a code back to plain http on another host.
 * Null on a machine reachable only on its own network.
 */
export function signInBase(config: Config): string | null {
  const base = publicBaseUrl(config);
  if (base.startsWith("https://")) return base;
  return allowsPrivateHosts(config) ? base : null;
}

export function oauthDepsFor(config: Config, store: ConnectionStore): OAuthDeps {
  const base = signInBase(config);
  return {
    store,
    net: netFor(allowsPrivateHosts(config)),
    clients: config.connections?.clients ?? {},
    redirectUri: base ? `${base}${CALLBACK_PATH}` : null,
    appName: appNameOf(config),
  };
}

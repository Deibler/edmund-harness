import { type KeyedSpec, keyedForHost, keyedUrl, plausibleKey, verifyKey } from "./keyed.ts";
import { AddressRefused, type Net, checked, fetchWithinOrigin, redirectTarget } from "./net.ts";
import {
  type Challenge,
  ConnectError,
  LoginExpired,
  type OAuthDeps,
  canRegister,
  discover,
  ensureClient,
  parseChallenge,
} from "./oauth.ts";
import { refreshTools } from "./remote.ts";
import type { Connection, RemoteTool } from "./store.ts";

/**
 * A person hands over an address: find out what is there and what it takes
 * to connect it. Nothing here waits for the person. A server that needs no
 * login is connected before this returns; one that needs a login gets a row
 * and a link, and the rest happens when they tap it.
 */

const PROBE_TIMEOUT_MS = 15_000;
const MAX_NAME_CHARS = 20;

export type ConnectOutcome =
  /** Usable now. `already` when this conversation had it before the call. */
  | { kind: "connected"; conn: Connection; tools: RemoteTool[]; already: boolean }
  /** The person has to sign in at `link`. */
  | { kind: "sign-in"; conn: Connection; link: string }
  /** Not connectable as asked, and why, for the model to pass on. */
  | { kind: "refused"; reason: string };

export type ConnectDeps = OAuthDeps & {
  /** The public address the sign-in page is on, or null when there is none. */
  linkBase: string | null;
  maxPerPerson: number;
  /** [connections.keyed]: services connected with a key instead of a sign-in. */
  keyedServices?: Record<string, KeyedSpec>;
};

type Probe =
  | { kind: "open"; transport: "http" | "sse" }
  | { kind: "login"; challenge: Challenge }
  | { kind: "moved"; to: URL }
  | { kind: "not-mcp"; status: number };

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "probe", version: "1.0.0" },
  },
});

const asksForLogin = (res: Response) =>
  res.status === 401 ||
  (res.status === 403 && /bearer/i.test(res.headers.get("www-authenticate") ?? ""));

/** One unauthenticated look at the address: does it speak MCP, and does it want a login. */
async function probe(net: Net, url: URL): Promise<Probe> {
  const fetchFn = checked(net, { timeoutMs: PROBE_TIMEOUT_MS });
  const posted = await fetchWithinOrigin(fetchFn, url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: INITIALIZE,
  });
  const res = posted.response;
  await res.body?.cancel();
  const elsewhere = redirectTarget(res, posted.url);
  if (elsewhere) return { kind: "moved", to: elsewhere };
  if (asksForLogin(res)) {
    return {
      kind: "login",
      challenge: parseChallenge(res.headers.get("www-authenticate"), posted.url),
    };
  }
  if (res.ok) return { kind: "open", transport: "http" };

  // An older server takes no POST at this address: it is opened with a GET.
  const got = await fetchWithinOrigin(fetchFn, url, { headers: { accept: "text/event-stream" } });
  await got.response.body?.cancel();
  if (asksForLogin(got.response)) {
    return {
      kind: "login",
      challenge: parseChallenge(got.response.headers.get("www-authenticate"), got.url),
    };
  }
  if (
    got.response.ok &&
    (got.response.headers.get("content-type") ?? "").includes("text/event-stream")
  ) {
    return { kind: "open", transport: "sse" };
  }
  return { kind: "not-mcp", status: res.status };
}

const GENERIC_LABELS = new Set(["mcp", "api", "www", "app", "server", "bindings"]);
const SUFFIX_LABELS = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

const slug = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_NAME_CHARS)
    .replace(/-+$/g, "");

/** `mcp.hevy.com` is "hevy": the label that is the service, not the plumbing around it. */
export function nameFromHost(hostname: string): string {
  const labels = hostname.toLowerCase().split(".").filter(Boolean);
  if (labels.length <= 1) return slug(labels[0] ?? "") || "server";
  labels.pop(); // the top-level domain
  if (labels.length > 1 && SUFFIX_LABELS.has(labels.at(-1) as string)) labels.pop();
  const named = [...labels].reverse().find((label) => !GENERIC_LABELS.has(label));
  return slug(named ?? labels.at(-1) ?? "") || "server";
}

function freeName(wanted: string, taken: Set<string>): string {
  if (!taken.has(wanted)) return wanted;
  for (let n = 2; n < 100; n++) {
    const tail = `-${n}`;
    const candidate = `${wanted.slice(0, MAX_NAME_CHARS - tail.length)}${tail}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("no free name for this connection");
}

const sameAddress = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

function parseAddress(raw: string): URL | null {
  const text = raw.trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
}

const refused = (reason: string): ConnectOutcome => ({ kind: "refused", reason });

export async function startConnection(
  deps: ConnectDeps,
  args: { sessionKey: string; url: string; name?: string },
): Promise<ConnectOutcome> {
  const url = parseAddress(args.url);
  if (!url) return refused(`"${args.url}" is not an address.`);
  url.hash = "";
  const keyed = keyedForHost(deps.keyedServices ?? {}, url.hostname);
  if (keyed) {
    return refused(
      `${keyed.spec.label} is connected with an API key from their own account, not a sign-in link: its sign-in lets in no app but its own. Ask them for their ${keyed.spec.label} API key${keyed.spec.key_help ? ` (${keyed.spec.key_help})` : ""} and call connect_with_key with service "${keyed.name}".`,
    );
  }

  let found: Probe;
  try {
    found = await probe(deps.net, url);
  } catch (err) {
    if (err instanceof AddressRefused) return refused(err.message);
    return refused(`${url.host} could not be reached: ${(err as Error).message}`);
  }
  if (found.kind === "moved") {
    return refused(
      `${url.href} redirects to ${found.to.origin}${found.to.pathname}. Connect that address instead if it is the one they mean.`,
    );
  }
  if (found.kind === "not-mcp") {
    return refused(
      `${url.href} does not answer as an MCP server (HTTP ${found.status}). The address may be missing its path: servers usually publish one ending in /mcp or /sse.`,
    );
  }

  const mine = deps.store.forSession(args.sessionKey);
  const taken = new Set(mine.map((c) => c.name));
  const wanted = slug(args.name ?? "") || nameFromHost(url.hostname);
  const full = () =>
    refused(
      `This conversation already has ${mine.length} connections, which is the limit. Disconnect one first (disconnect_mcp).`,
    );

  if (found.kind === "open") {
    const existing = mine.find((c) => sameAddress(c.url, url.href));
    if (!existing && mine.length >= deps.maxPerPerson) return full();
    const conn =
      existing ??
      deps.store.create({
        sessionKey: args.sessionKey,
        name: freeName(wanted, taken),
        url: url.href,
        transport: found.transport,
        auth: "none",
        status: "pending",
      });
    try {
      const { tools } = await refreshTools(deps, conn, deps.appName);
      deps.store.markConnected(conn.id, found.transport);
      return {
        kind: "connected",
        conn: deps.store.get(conn.id) as Connection,
        tools,
        already: existing?.status === "connected",
      };
    } catch (err) {
      if (!existing) deps.store.delete(conn.id);
      return refused(`${url.host} answered, but not as an MCP server: ${(err as Error).message}`);
    }
  }

  // It wants a login.
  let conn: Connection | null = null;
  let made = false;
  try {
    const d = await discover(deps.net, url, found.challenge);
    if (!canRegister(deps, d.url, d.metadata)) {
      const host = new URL(d.url).host;
      const back = deps.redirectUri ?? "<[dashboard] external_url>/connect/callback";
      throw new ConnectError(
        "needs-client",
        `${host} does not let a new app register itself: it only accepts apps it has issued credentials to, so there is no way to sign anyone in yet. The operator has to ask ${new URL(d.issuer).host} for a client id and secret (giving them the redirect address ${back}) and add them to config.toml under [connections.clients."${host}"]. Tell them that plainly; a retry will not change it.`,
      );
    }
    if (!deps.redirectUri || !deps.linkBase) {
      throw new ConnectError(
        "no-public-address",
        "This machine has no public https address for a sign-in to return to, so nobody can be signed in from their phone. The operator has to set [dashboard] external_url.",
      );
    }
    const existing = mine.find((c) => sameAddress(c.url, d.url)) ?? null;
    if (existing?.status === "connected") {
      try {
        const { tools } = await refreshTools(deps, existing, deps.appName);
        return { kind: "connected", conn: existing, tools, already: true };
      } catch (err) {
        // A dead login falls through to a fresh link; a server that is merely
        // down is still connected and says so.
        if (!(err instanceof LoginExpired)) {
          return refused(
            `${existing.name} is connected, but ${new URL(d.url).host} is not answering right now: ${(err as Error).message}`,
          );
        }
      }
    }
    if (!existing && mine.length >= deps.maxPerPerson) return full();
    conn =
      existing ??
      deps.store.create({
        sessionKey: args.sessionKey,
        name: freeName(wanted, taken),
        url: d.url,
        auth: "oauth",
        status: "pending",
      });
    made = !existing;
    deps.store.setDiscovery(conn.id, {
      url: d.url,
      issuer: d.issuer,
      asMetadata: d.metadata as unknown as Record<string, unknown>,
      resource: d.resource,
      scope: d.scope,
    });
    conn = deps.store.get(conn.id) as Connection;
    // Registering now, not at the tap, so a server that refuses says so here.
    await ensureClient(deps, conn);
    return { kind: "sign-in", conn, link: `${deps.linkBase}/connect/${conn.id}` };
  } catch (err) {
    if (conn && made) deps.store.delete(conn.id);
    if (err instanceof ConnectError || err instanceof AddressRefused) return refused(err.message);
    return refused(`${url.host} could not be set up: ${(err as Error).message}`);
  }
}

/**
 * A person texted the key to one of [connections.keyed]. The key is checked
 * with the service, then the server is started with it and must list its
 * tools, before the connection counts. A second key for the same service
 * replaces the first.
 */
export async function connectWithKey(
  deps: ConnectDeps & { fetch?: typeof fetch },
  args: { sessionKey: string; service: string; key: string },
): Promise<ConnectOutcome> {
  const spec = deps.keyedServices?.[args.service];
  if (!spec) {
    const known = Object.keys(deps.keyedServices ?? {});
    return refused(
      `"${args.service}" is not a service that connects with a key here. Those that do: ${known.join(", ") || "none"}.`,
    );
  }
  const key = plausibleKey(args.key);
  if (!key) {
    return refused(
      `That does not look like a ${spec.label} key: a key is one unbroken run of letters, digits and symbols. Ask them to copy it again.`,
    );
  }
  const verdict = await verifyKey(spec, key, deps.fetch);
  if (verdict.kind === "refused") {
    return refused(
      `${spec.label} turned that key down, so nothing was saved. It may have a typo, or have been deleted or replaced on their side. Ask them for the current one${spec.key_help ? ` (${spec.key_help})` : ""}.`,
    );
  }
  if (verdict.kind === "unknown" && spec.verify) {
    return refused(
      `${spec.label} could not be asked whether the key is good (${verdict.why}), so nothing was saved. Try again in a little while.`,
    );
  }

  const mine = deps.store.forSession(args.sessionKey);
  const existing = mine.find((c) => c.name === args.service) ?? null;
  if (existing && existing.auth !== "key") {
    return refused(
      `This conversation already has a connection named ${existing.name} (${new URL(existing.url).host}). Disconnect it first (disconnect_mcp).`,
    );
  }
  if (!existing && mine.length >= deps.maxPerPerson) {
    return refused(
      `This conversation already has ${mine.length} connections, which is the limit. Disconnect one first (disconnect_mcp).`,
    );
  }
  const previousKey = existing?.accessToken ?? null;
  const conn =
    existing ??
    deps.store.create({
      sessionKey: args.sessionKey,
      name: args.service,
      url: keyedUrl(args.service),
      auth: "key",
      status: "pending",
    });
  deps.store.saveTokens(conn.id, { accessToken: key, refreshToken: null, expiresAtMs: null });
  try {
    const { tools } = await refreshTools({ ...deps, keyed: spec }, conn, deps.appName);
    return {
      kind: "connected",
      conn: deps.store.get(conn.id) as Connection,
      tools,
      already: existing?.status === "connected" && previousKey === key,
    };
  } catch (err) {
    if (existing && previousKey) {
      deps.store.saveTokens(conn.id, {
        accessToken: previousKey,
        refreshToken: null,
        expiresAtMs: null,
      });
    } else if (existing) {
      deps.store.markExpired(conn.id, (err as Error).message);
    } else {
      deps.store.delete(conn.id);
    }
    const lead = verdict.kind === "good" ? `${spec.label} accepted the key, but ` : "";
    return refused(`${lead}${(err as Error).message}. Nothing new was saved.`);
  }
}

/** What the conversation is told when a sign-in lands (see routes/connect.ts). */
export const CONNECTION_EVENT_PREFIX = "[CONNECTION]";

export function connectedEvent(
  conn: Connection,
  outcome: { tools: RemoteTool[] } | { error: string },
): string {
  const host = new URL(conn.url).host;
  const what =
    "tools" in outcome
      ? `It offers ${outcome.tools.length} tool${outcome.tools.length === 1 ? "" : "s"}${
          outcome.tools.length > 0
            ? ` (${outcome.tools
                .slice(0, 12)
                .map((t) => t.name)
                .join(", ")}${outcome.tools.length > 12 ? ", …" : ""})`
            : ""
        }, loaded for this turn as mcp__acct-${conn.name}__*.`
      : `They are signed in, but asking ${host} for its tools failed (${outcome.error}), so say it is signed in and that you will try it when they next ask.`;
  return `${CONNECTION_EVENT_PREFIX} The person just finished signing in on the page you sent: "${conn.name}" (${host}) is now connected to this conversation with their own login. ${what} Tell them in one short line that it worked. If they were waiting on something that needed it, do that now.`;
}

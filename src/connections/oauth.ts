import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type {
  AuthorizationServerMetadata,
  OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { AddressRefused, type Net, checked } from "./net.ts";
import type { Connection, ConnectionStore, OAuthClient } from "./store.ts";

/**
 * Signing a person in to their own MCP server.
 *
 * The protocol work (metadata formats, PKCE, client authentication, the token
 * requests) is the MCP SDK's. What is decided here is the order, what is kept,
 * and the cases the standard path does not cover, each of them measured on
 * 2026-11-29 against twenty public servers:
 *
 *  - 14 of the 18 that answered let a new client register itself. Those need
 *    nothing from anybody: `ensureClient` registers on the spot.
 *  - 4 (Hevy, GitHub, Asana, HubSpot) publish no way to register and only
 *    accept an app they issued credentials to. Those work once the operator
 *    has credentials from them in `[connections.clients]`, and until then the
 *    answer says exactly that.
 *  - Hevy names `https://hevy.com` as its authorization server, and that
 *    address serves the website's HTML where the metadata should be; the
 *    document is on the MCP server's own origin. `discover` looks there second.
 *  - Hevy's endpoint is `/mcp` and people paste the bare host. The server's
 *    own metadata names the endpoint, so it is taken from there.
 */

const DISCOVERY_TIMEOUT_MS = 15_000;
const TOKEN_TIMEOUT_MS = 20_000;
/** A token this close to its end is renewed before it is used. */
const RENEW_EARLY_MS = 60_000;
/** How long one process may hold the right to renew, and how long others wait. */
const LEASE_MS = 30_000;
const LEASE_POLL_MS = 500;
const LEASE_POLLS = 40;

export type ConnectProblem =
  /** It asks for a login and publishes nothing about how to get one. */
  | "no-metadata"
  /** It registers nobody, and the operator has no credentials for it. */
  | "needs-client"
  /** Its metadata describes a different server than the one asked for. */
  | "resource-mismatch"
  /** This machine has no public https address for a sign-in to come back to. */
  | "no-public-address"
  | "registration-failed";

export class ConnectError extends Error {
  constructor(
    readonly problem: ConnectProblem,
    message: string,
  ) {
    super(message);
    this.name = "ConnectError";
  }
}

/** The login is gone and only the person can bring it back. */
export class LoginExpired extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginExpired";
  }
}

export type ConfiguredClient = { client_id: string; client_secret: string; scope?: string };

export type OAuthDeps = {
  store: ConnectionStore;
  net: Net;
  /** [connections.clients], keyed by the server's host. */
  clients: Record<string, ConfiguredClient>;
  /** <public address>/connect/callback, or null when there is no such address. */
  redirectUri: string | null;
  /** What the person sees asking for access on the server's consent page. */
  appName: string;
  now?: () => number;
};

/** What a 401's WWW-Authenticate header says about where to go next. */
export type Challenge = { resourceMetadataUrl: URL | null; scope: string | null };

export function parseChallenge(header: string | null, serverUrl: URL): Challenge {
  const field = (name: string) =>
    header?.match(new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, "i"))?.[1] ?? null;
  let resourceMetadataUrl: URL | null = null;
  const named = field("resource_metadata");
  if (named) {
    try {
      const url = new URL(named);
      // A challenge may only send us to its own server for the metadata.
      if (url.origin === serverUrl.origin) resourceMetadataUrl = url;
    } catch {}
  }
  return { resourceMetadataUrl, scope: field("scope") };
}

export type Discovery = {
  /** The endpoint to connect to: the one given, or the one the server names. */
  url: string;
  issuer: string;
  metadata: AuthorizationServerMetadata;
  resource: string | null;
  scope: string | null;
};

const sameIssuer = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

async function metadataAt(issuer: string, net: Net): Promise<AuthorizationServerMetadata | null> {
  try {
    const found = await discoverAuthorizationServerMetadata(issuer, {
      fetchFn: checked(net, { timeoutMs: DISCOVERY_TIMEOUT_MS }),
    });
    return found ?? null;
  } catch (err) {
    if (err instanceof AddressRefused) throw err;
    // A page that is not the document (HTML, a 5xx): the same as none.
    return null;
  }
}

/** Learn where and how to sign in to the server at `given`. */
export async function discover(net: Net, given: URL, challenge: Challenge): Promise<Discovery> {
  let resourceMetadata: OAuthProtectedResourceMetadata | null = null;
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(
      given,
      challenge.resourceMetadataUrl
        ? { resourceMetadataUrl: challenge.resourceMetadataUrl }
        : undefined,
      checked(net, { timeoutMs: DISCOVERY_TIMEOUT_MS }),
    );
  } catch (err) {
    if (err instanceof AddressRefused) throw err;
    // Not published. The server's own origin is then its authorization server.
  }

  const serverOrigin = new URL("/", given).href;
  const issuer = resourceMetadata?.authorization_servers?.[0] ?? serverOrigin;
  let metadata = await metadataAt(issuer, net);
  if (!metadata && new URL(issuer).origin !== given.origin) {
    const atServer = await metadataAt(serverOrigin, net);
    if (atServer && sameIssuer(String(atServer.issuer), issuer)) metadata = atServer;
  }
  if (!metadata) {
    throw new ConnectError(
      "no-metadata",
      `${given.host} asks for a login but publishes nothing about how to get one (no OAuth metadata at ${new URL(issuer).host}).`,
    );
  }

  let url = given;
  let resource: string | null = null;
  if (resourceMetadata?.resource) {
    const named = new URL(resourceMetadata.resource);
    if (named.origin !== given.origin) {
      throw new ConnectError(
        "resource-mismatch",
        `${given.host} describes itself as ${named.origin}, a different server. Not connecting.`,
      );
    }
    resource = resourceMetadata.resource;
    if (!checkResourceAllowed({ requestedResource: given, configuredResource: named })) {
      url = named;
    }
  }

  const offered = Array.isArray(metadata.scopes_supported) ? metadata.scopes_supported : [];
  let scope =
    challenge.scope ??
    (resourceMetadata?.scopes_supported?.length
      ? resourceMetadata.scopes_supported.join(" ")
      : null);
  // Without it some servers issue a token that cannot be renewed.
  if (scope && offered.includes("offline_access") && !scope.split(" ").includes("offline_access")) {
    scope = `${scope} offline_access`;
  }
  return { url: url.href, issuer, metadata, resource, scope };
}

function configuredFor(deps: OAuthDeps, url: string): ConfiguredClient | null {
  const { host, hostname } = new URL(url);
  return deps.clients[host] ?? deps.clients[hostname] ?? null;
}

/** True when signing in to this server can be set up without the operator. */
export function canRegister(deps: OAuthDeps, url: string, metadata: AuthorizationServerMetadata) {
  return Boolean(configuredFor(deps, url)) || Boolean(metadata.registration_endpoint);
}

function metadataOf(conn: Connection): AuthorizationServerMetadata {
  if (!conn.issuer || !conn.asMetadata) {
    throw new ConnectError("no-metadata", `nothing is known about how to sign in to ${conn.name}`);
  }
  return conn.asMetadata as unknown as AuthorizationServerMetadata;
}

/**
 * The host a person's browser is sent to, for telling them before they go.
 * It is read from where the browser will really land: a server can name an
 * authorization server and put its login page on another host.
 */
export function signInHost(conn: Connection): string {
  const endpoint = (conn.asMetadata as { authorization_endpoint?: unknown } | null)
    ?.authorization_endpoint;
  try {
    return new URL(String(endpoint)).host;
  } catch {
    return new URL(conn.issuer ?? conn.url).host;
  }
}

/**
 * The client this connection signs in as, for the address a sign-in returns
 * to today. A registered client is tied to the redirect address it was
 * registered with, and a tunnel's address can change, so a client whose
 * address is no longer ours is registered again rather than kept.
 */
export async function ensureClient(deps: OAuthDeps, conn: Connection): Promise<OAuthClient> {
  if (!deps.redirectUri) {
    throw new ConnectError(
      "no-public-address",
      "This machine has no public https address for a sign-in to return to. Set [dashboard] external_url.",
    );
  }
  const metadata = metadataOf(conn);
  const configured = configuredFor(deps, conn.url);
  if (configured) {
    const client: OAuthClient = {
      client_id: configured.client_id,
      ...(configured.client_secret ? { client_secret: configured.client_secret } : {}),
    };
    deps.store.setClient(conn.id, client, deps.redirectUri, "configured");
    return client;
  }
  if (
    conn.client &&
    conn.clientSource === "registered" &&
    conn.clientRedirectUri === deps.redirectUri
  ) {
    return conn.client;
  }
  if (!metadata.registration_endpoint) {
    const host = new URL(conn.url).host;
    throw new ConnectError(
      "needs-client",
      `${host} does not let a new app register itself: it only accepts apps it has issued credentials to. The operator has to get a client id and secret from them (redirect address ${deps.redirectUri}) and add them under [connections.clients."${host}"].`,
    );
  }
  const methods = metadata.token_endpoint_auth_methods_supported;
  const method =
    !methods || methods.includes("none")
      ? "none"
      : methods.includes("client_secret_post")
        ? "client_secret_post"
        : "client_secret_basic";
  try {
    const registered = await registerClient(conn.issuer as string, {
      metadata,
      clientMetadata: {
        client_name: deps.appName,
        redirect_uris: [deps.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: method,
        ...(conn.scope ? { scope: conn.scope } : {}),
      },
      fetchFn: checked(deps.net, { timeoutMs: TOKEN_TIMEOUT_MS }),
    });
    const client = registered as unknown as OAuthClient;
    deps.store.setClient(conn.id, client, deps.redirectUri, "registered");
    return client;
  } catch (err) {
    if (err instanceof AddressRefused) throw err;
    throw new ConnectError(
      "registration-failed",
      `${new URL(conn.issuer as string).host} refused to register a new app: ${(err as Error).message}`,
    );
  }
}

/**
 * Start one sign-in: the address to send the person's browser to. Made when
 * they tap, not when the link is sent, so a link read an hour later works.
 */
export async function beginSignIn(deps: OAuthDeps, conn: Connection): Promise<URL> {
  const client = await ensureClient(deps, conn);
  const redirectUri = deps.redirectUri as string;
  const scope = configuredFor(deps, conn.url)?.scope ?? conn.scope ?? undefined;
  const { authorizationUrl, codeVerifier } = await startAuthorization(conn.issuer as string, {
    metadata: metadataOf(conn),
    clientInformation: client,
    redirectUrl: redirectUri,
    scope,
    resource: conn.resource ?? undefined,
  });
  // The person's browser goes here, so it is checked like any address we call.
  await deps.net.check(authorizationUrl);
  const state = deps.store.startFlow(
    { connectionId: conn.id, codeVerifier, redirectUri },
    (deps.now ?? Date.now)(),
  );
  authorizationUrl.searchParams.set("state", state);
  return authorizationUrl;
}

/** The person came back with a code: trade it for their tokens. */
export async function finishSignIn(
  deps: OAuthDeps,
  args: { state: string; code: string },
): Promise<Connection> {
  const now = (deps.now ?? Date.now)();
  const flow = deps.store.takeFlow(args.state, now);
  if (!flow) throw new Error("This sign-in link has expired or was already used.");
  const conn = deps.store.get(flow.connectionId);
  if (!conn || !conn.client) throw new Error("This connection no longer exists.");
  const tokens = await exchangeAuthorization(conn.issuer as string, {
    metadata: metadataOf(conn),
    clientInformation: conn.client,
    authorizationCode: args.code,
    codeVerifier: flow.codeVerifier,
    redirectUri: flow.redirectUri,
    resource: conn.resource ?? undefined,
    fetchFn: checked(deps.net, { timeoutMs: TOKEN_TIMEOUT_MS }),
  });
  deps.store.saveTokens(
    conn.id,
    {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? null,
      expiresAtMs: tokens.expires_in ? now + tokens.expires_in * 1000 : null,
    },
    now,
  );
  return deps.store.get(conn.id) as Connection;
}

/** An answer from the token endpoint that means "sign in again", not "try later". */
function isRefusal(err: unknown): boolean {
  const code = (err as { errorCode?: unknown })?.errorCode;
  return code === "invalid_grant" || code === "invalid_client" || code === "unauthorized_client";
}

type TokenDeps = Pick<OAuthDeps, "store" | "net" | "now">;

async function renew(deps: TokenDeps, conn: Connection): Promise<string> {
  const now = deps.now ?? Date.now;
  try {
    const tokens = await refreshAuthorization(conn.issuer as string, {
      metadata: metadataOf(conn),
      clientInformation: conn.client as OAuthClient,
      refreshToken: conn.refreshToken as string,
      resource: conn.resource ?? undefined,
      fetchFn: checked(deps.net, { timeoutMs: TOKEN_TIMEOUT_MS }),
    });
    deps.store.saveTokens(
      conn.id,
      {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token ?? conn.refreshToken,
        expiresAtMs: tokens.expires_in ? now() + tokens.expires_in * 1000 : null,
      },
      now(),
    );
    return tokens.access_token;
  } catch (err) {
    if (isRefusal(err)) {
      const why = `${new URL(conn.issuer as string).host} would not renew the login`;
      deps.store.markExpired(conn.id, why);
      throw new LoginExpired(why);
    }
    // Their server or the network: the login may be as good as it was.
    deps.store.releaseRefreshLease(conn.id);
    throw err;
  }
}

/**
 * The token to call this connection's server with, renewed first when it is
 * about to run out. `rejected` is a token the server just refused: it is
 * renewed whatever the clock says, unless another process already has.
 * Null for a server that asks for no login. Throws LoginExpired when only the
 * person can fix it.
 */
export async function accessToken(
  deps: TokenDeps,
  id: string,
  opts: { rejected?: string } = {},
): Promise<string | null> {
  const now = deps.now ?? Date.now;
  for (let poll = 0; poll < LEASE_POLLS; poll++) {
    const conn = deps.store.get(id);
    if (!conn) throw new LoginExpired("this connection was removed");
    if (conn.auth === "none") return null;
    if (conn.status !== "connected" || !conn.accessToken) {
      throw new LoginExpired(conn.lastError ?? "nobody is signed in to this connection");
    }
    const inDate = conn.expiresAtMs === null || conn.expiresAtMs - RENEW_EARLY_MS > now();
    if (inDate && conn.accessToken !== opts.rejected) return conn.accessToken;
    if (!conn.refreshToken) {
      const why = "the login ran out and the server gave no way to renew it";
      deps.store.markExpired(id, why);
      throw new LoginExpired(why);
    }
    if (deps.store.takeRefreshLease(id, LEASE_MS, now())) return renew(deps, conn);
    await Bun.sleep(LEASE_POLL_MS);
  }
  throw new Error("this login is being renewed by another process and has not finished");
}

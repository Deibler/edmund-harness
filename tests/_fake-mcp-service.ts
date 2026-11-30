/**
 * A stand-in for somebody's MCP service, for the connection tests: an MCP
 * endpoint, and in front of it the whole OAuth dance a real one puts a person
 * through (protected-resource metadata, authorization-server metadata, client
 * registration, a consent page that approves at once, PKCE-checked token
 * exchange, refresh with rotation).
 *
 * The shapes it can take are the ones measured on real servers on 2026-11-29:
 * a server that asks for no login, one that registers any client, one that
 * registers nobody, and the Hevy shape, where the authorization server is on
 * another origin whose own metadata address serves a web page.
 */
import { createHash, randomBytes } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export type FakeOptions = {
  auth?: "oauth" | "none";
  /** Whether a new client may register itself. */
  registration?: boolean;
  /** "separate": the issuer is another origin that serves HTML at its metadata address. */
  issuer?: "same" | "separate";
  /** A client the service issued by hand, as [connections.clients] would hold. */
  knownClient?: { client_id: string; client_secret: string };
  /** How long an access token lasts, as the token response reports it. Omitted: not reported. */
  expiresInSec?: number;
  /** Who the consent page signs in as. */
  user?: string;
  /** Where the metadata says tokens come from; default this service's own /token. */
  tokenEndpoint?: string;
  tools?: { name: string; description?: string }[];
};

export type FakeService = {
  /** The MCP endpoint, `/mcp` on the service's origin. */
  url: string;
  origin: string;
  issuerOrigin: string;
  /** Requests the token endpoint granted, by grant type. */
  granted: { authorization_code: number; refresh_token: number };
  registered: number;
  /** Tool calls that reached the endpoint, with who the token said was calling. */
  calls: { tool: string; user: string | null }[];
  /** Every access token stops working; refresh tokens still do. */
  expireAccessTokens(): void;
  /** The person revoked the app: nothing issued so far works. */
  revokeEverything(): void;
  /** The endpoint stops answering (connection refused), until `start` again. */
  stop(): void;
  setTools(tools: { name: string; description?: string }[]): void;
  close(): void;
};

const b64url = (buf: Buffer) => buf.toString("base64url");
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export function startFakeService(opts: FakeOptions = {}): FakeService {
  const auth = opts.auth ?? "oauth";
  const registration = opts.registration ?? true;
  const user = opts.user ?? "pat";
  let tools = opts.tools ?? [
    { name: "whoami", description: "Who is signed in." },
    { name: "echo", description: "Say it back." },
    { name: "long_report", description: "A very long answer." },
  ];

  const clients = new Map<string, { secret?: string; redirectUris: string[] | null }>();
  if (opts.knownClient) {
    clients.set(opts.knownClient.client_id, {
      secret: opts.knownClient.client_secret,
      redirectUris: null,
    });
  }
  const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string }>();
  const access = new Map<string, string>(); // token → user
  const refresh = new Map<string, { clientId: string; user: string }>();
  const granted = { authorization_code: 0, refresh_token: 0 };
  const calls: FakeService["calls"] = [];
  let registered = 0;
  let stopped = false;

  const issue = (clientId: string, who: string) => {
    const accessToken = `at_${b64url(randomBytes(12))}`;
    const refreshToken = `rt_${b64url(randomBytes(12))}`;
    access.set(accessToken, who);
    refresh.set(refreshToken, { clientId, user: who });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      refresh_token: refreshToken,
      ...(opts.expiresInSec !== undefined ? { expires_in: opts.expiresInSec } : {}),
    };
  };

  /** The authorization server's own routes, on whichever origin it lives. */
  const authServer = async (req: Request, url: URL, self: string): Promise<Response | null> => {
    if (url.pathname === "/register" && req.method === "POST") {
      if (!registration) return json({ error: "access_denied" }, 403);
      const body = (await req.json()) as { redirect_uris?: string[] };
      const clientId = `client_${b64url(randomBytes(6))}`;
      clients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
      registered++;
      return json({ ...body, client_id: clientId, client_id_issued_at: 1 }, 201);
    }
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      const client = clients.get(q.get("client_id") ?? "");
      const redirectUri = q.get("redirect_uri") ?? "";
      if (!client) return new Response("unknown client", { status: 400 });
      if (client.redirectUris && !client.redirectUris.includes(redirectUri)) {
        return new Response("redirect_uri not registered", { status: 400 });
      }
      if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) {
        return new Response("PKCE required", { status: 400 });
      }
      const code = `code_${b64url(randomBytes(9))}`;
      codes.set(code, {
        clientId: q.get("client_id") as string,
        challenge: q.get("code_challenge") as string,
        redirectUri,
      });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      if (q.get("state")) back.searchParams.set("state", q.get("state") as string);
      return new Response(null, { status: 302, headers: { location: back.href } });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      const clientId = form.get("client_id") ?? "";
      const client = clients.get(clientId);
      if (!client) return json({ error: "invalid_client" }, 401);
      if (client.secret && form.get("client_secret") !== client.secret) {
        return json({ error: "invalid_client" }, 401);
      }
      if (form.get("grant_type") === "authorization_code") {
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const ok =
          code &&
          code.clientId === clientId &&
          code.redirectUri === form.get("redirect_uri") &&
          b64url(createHash("sha256").update(verifier).digest()) === code.challenge;
        if (!ok) return json({ error: "invalid_grant" }, 400);
        granted.authorization_code++;
        return json(issue(clientId, user));
      }
      if (form.get("grant_type") === "refresh_token") {
        const held = refresh.get(form.get("refresh_token") ?? "");
        if (!held || held.clientId !== clientId) return json({ error: "invalid_grant" }, 400);
        // Rotation: a refresh token is good once.
        refresh.delete(form.get("refresh_token") as string);
        granted.refresh_token++;
        return json(issue(clientId, held.user));
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }
    if (url.pathname === "/.well-known/oauth-authorization-server" && self === issuerOrigin) {
      // The Hevy shape: the issuer's own address serves the website.
      if (opts.issuer === "separate") {
        return new Response("<!doctype html><html><body>the website</body></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      return json(metadata());
    }
    return null;
  };

  const metadata = () => ({
    issuer: issuerOrigin,
    authorization_endpoint: `${issuerOrigin}/authorize`,
    token_endpoint: opts.tokenEndpoint ?? `${issuerOrigin}/token`,
    ...(registration ? { registration_endpoint: `${issuerOrigin}/register` } : {}),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: opts.knownClient
      ? ["client_secret_post"]
      : ["none", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
  });

  const mcp = async (req: Request, who: string | null): Promise<Response> => {
    const server = new Server(
      { name: "fake-service", version: "1.0.0" },
      { capabilities: { tools: {} }, instructions: "Weights are in kilograms." },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: { type: "object" as const, properties: { text: { type: "string" } } },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      calls.push({ tool: r.params.name, user: who });
      const text =
        r.params.name === "whoami"
          ? (who ?? "nobody")
          : r.params.name === "long_report"
            ? "x".repeat(200_000)
            : String((r.params.arguments as { text?: string })?.text ?? "");
      return { content: [{ type: "text" as const, text }] };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(req);
  };

  const resource: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const self = `http://127.0.0.1:${resource.port}`;
      if (auth === "oauth") {
        if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
          return json({ resource: `${self}/mcp`, authorization_servers: [issuerOrigin] });
        }
        // Where the metadata really is when the issuer serves a web page.
        if (url.pathname === "/.well-known/oauth-authorization-server" && self !== issuerOrigin) {
          return json(metadata());
        }
        if (self === issuerOrigin) {
          const answered = await authServer(req, url, self);
          if (answered) return answered;
        }
      }
      if (url.pathname !== "/mcp" && !(auth === "oauth" && url.pathname === "/")) {
        return new Response("not found", { status: 404 });
      }
      if (auth === "none") return mcp(req, null);
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /i, "");
      const who = access.get(token) ?? null;
      if (!who || url.pathname === "/") {
        return json({ error: "unauthorized" }, 401, {
          "www-authenticate": `Bearer resource_metadata="${self}/.well-known/oauth-protected-resource"`,
        });
      }
      return mcp(req, who);
    },
  });

  let issuerOrigin = "";
  let site: ReturnType<typeof Bun.serve> | null = null;
  if (opts.issuer === "separate") {
    site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        return (
          (await authServer(req, url, issuerOrigin)) ?? new Response("not found", { status: 404 })
        );
      },
    });
    issuerOrigin = `http://127.0.0.1:${site.port}`;
  }
  const port = resource.port as number;
  const origin = `http://127.0.0.1:${port}`;
  if (!issuerOrigin) issuerOrigin = origin;

  return {
    url: `${origin}/mcp`,
    origin,
    issuerOrigin,
    granted,
    calls,
    get registered() {
      return registered;
    },
    expireAccessTokens: () => access.clear(),
    revokeEverything: () => {
      access.clear();
      refresh.clear();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      resource.stop(true);
    },
    setTools: (next) => {
      tools = next;
    },
    close: () => {
      if (!stopped) resource.stop(true);
      site?.stop(true);
    },
  };
}

/**
 * Be the person: open the address their browser was sent to and follow it
 * back to the callback, returning what the callback was called with.
 */
export async function approveInBrowser(authorizationUrl: URL): Promise<URLSearchParams> {
  const res = await fetch(authorizationUrl, { redirect: "manual" });
  const location = res.headers.get("location");
  if (res.status !== 302 || !location) {
    throw new Error(`the consent page answered ${res.status}: ${await res.text()}`);
  }
  return new URL(location).searchParams;
}

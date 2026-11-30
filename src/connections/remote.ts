import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type KeyedSpec, openKeyed } from "./keyed.ts";
import { type FetchLike, type Net, checked } from "./net.ts";
import { LoginExpired, accessToken } from "./oauth.ts";
import type { Connection, ConnectionStore, RemoteTool } from "./store.ts";

/**
 * Talking to a person's server as that person.
 *
 * One place adds the token, so one place decides where a token may go (the
 * connection's own origin and nowhere else) and what a refusal means (renew
 * once, and if the renewed token is refused too the login is dead).
 */

/** A connection named `hevy` is the MCP server `acct-hevy`: no name a person
 *  picks can collide with a server the harness builds, and a tool call from
 *  one is recognisable by its name alone (src/security/watch/classify.ts). */
export const SERVER_PREFIX = "acct-";
export const serverNameOf = (conn: Pick<Connection, "name">) => `${SERVER_PREFIX}${conn.name}`;

/** A server is someone else's text in the prompt: it gets this much of it. */
const MAX_TOOLS = 200;
const MAX_TOOL_PAGES = 10;
const MAX_DESCRIPTION_CHARS = 4_000;
const MAX_INSTRUCTIONS_CHARS = 4_000;
const CONNECT_TIMEOUT_MS = 12_000;
const LIST_TIMEOUT_MS = 12_000;

type RemoteDeps = {
  store: ConnectionStore;
  net: Net;
  now?: () => number;
  /** How a keyed connection's server is started ([connections.keyed]). */
  keyed?: KeyedSpec | null;
};

export function authedFetch(deps: RemoteDeps, conn: Pick<Connection, "id" | "url">): FetchLike {
  const base = checked(deps.net);
  const home = new URL(conn.url).origin;
  return async (input, init = {}) => {
    const url = new URL(String(input));
    // The token is this server's. A request anywhere else goes without it.
    if (url.origin !== home) return base(url, init);
    const send = (token: string | null) => {
      const headers = new Headers(init.headers);
      if (token) headers.set("authorization", `Bearer ${token}`);
      return base(url, { ...init, headers });
    };
    const token = await accessToken(deps, conn.id);
    const first = await send(token);
    if (first.status !== 401 || !token) return first;
    await first.body?.cancel();
    const renewed = await accessToken(deps, conn.id, { rejected: token });
    const second = await send(renewed);
    if (second.status !== 401) return second;
    await second.body?.cancel();
    const why = `${url.host} refused a login it had just renewed`;
    deps.store.markExpired(conn.id, why);
    throw new LoginExpired(why);
  };
}

export type Remote = {
  client: Client;
  transport: "http" | "sse" | "stdio";
  instructions: string | null;
  /** Tools the server has that are not offered. */
  hidden?: Set<string>;
  close: () => Promise<void>;
};

async function connectWith(
  kind: "http" | "sse",
  url: URL,
  fetchFn: FetchLike,
  clientName: string,
): Promise<Client> {
  const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities: {} });
  const transport =
    kind === "http"
      ? new StreamableHTTPClientTransport(url, { fetch: fetchFn })
      : new SSEClientTransport(url, { fetch: fetchFn, eventSourceInit: { fetch: fetchFn } });
  try {
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    return client;
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

/**
 * Open the server. Streamable HTTP first and the older SSE transport second
 * (or the other way round once SSE is known to be what it speaks); which one
 * worked is remembered so the next open does not try the wrong one first.
 */
export async function openRemote(
  deps: RemoteDeps,
  conn: Connection,
  clientName: string,
): Promise<Remote> {
  if (conn.auth === "key") return openKeyed(deps.store, conn, deps.keyed, clientName);
  const fetchFn = authedFetch(deps, conn);
  const url = new URL(conn.url);
  const order: ("http" | "sse")[] = conn.transport === "sse" ? ["sse", "http"] : ["http", "sse"];
  let firstError: unknown = null;
  for (const kind of order) {
    try {
      const client = await connectWith(kind, url, fetchFn, clientName);
      if (kind !== conn.transport) deps.store.setTransport(conn.id, kind);
      const instructions = client.getInstructions()?.slice(0, MAX_INSTRUCTIONS_CHARS) ?? null;
      return { client, transport: kind, instructions, close: () => client.close() };
    } catch (err) {
      if (err instanceof LoginExpired) throw err;
      firstError ??= err;
    }
  }
  throw firstError;
}

/**
 * What the server offers, bounded in count and in how much each tool may say
 * about itself. Not in name length: a tool whose whole name came to 82
 * characters was listed and called by CLI 2.1.332 (measured 2026-11-29).
 */
export async function listRemoteTools(
  remote: Remote,
): Promise<{ tools: RemoteTool[]; skipped: string[] }> {
  const tools: RemoteTool[] = [];
  const skipped: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const listed = await remote.client.listTools(cursor ? { cursor } : undefined, {
      timeout: LIST_TIMEOUT_MS,
    });
    for (const tool of listed.tools) {
      if (remote.hidden?.has(tool.name)) continue;
      if (tools.length >= MAX_TOOLS) {
        skipped.push(tool.name);
        continue;
      }
      tools.push({
        name: tool.name,
        ...(tool.description
          ? { description: tool.description.slice(0, MAX_DESCRIPTION_CHARS) }
          : {}),
        inputSchema: tool.inputSchema as Record<string, unknown>,
        ...(tool.annotations ? { annotations: tool.annotations as Record<string, unknown> } : {}),
      });
    }
    cursor = listed.nextCursor;
    if (!cursor) break;
  }
  return { tools, skipped };
}

/**
 * Ask the server what it offers and keep the answer. This is the proof a
 * connection works: a token the authorization server issued says nothing
 * about whether the MCP server accepts it.
 */
export async function refreshTools(
  deps: RemoteDeps,
  conn: Connection,
  clientName: string,
): Promise<{ tools: RemoteTool[]; skipped: string[] }> {
  const remote = await openRemote(deps, conn, clientName);
  try {
    const found = await listRemoteTools(remote);
    deps.store.saveTools(conn.id, found.tools, remote.instructions, (deps.now ?? Date.now)());
    return found;
  } finally {
    await remote.close().catch(() => {});
  }
}

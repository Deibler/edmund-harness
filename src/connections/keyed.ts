import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Config } from "../config/config.ts";
import type { Connection, ConnectionStore } from "./store.ts";

/** A server that is open, however it was reached. */
export type Remote = {
  client: Client;
  transport: "http" | "sse" | "stdio";
  instructions: string | null;
  /** Tools the server has that are not offered. */
  hidden?: Set<string>;
  close: () => Promise<void>;
};

/**
 * Connections made with an API key a person texts in, for services whose
 * sign-in lets in no app but their own ([connections.keyed]).
 *
 * The key is kept where a login's token is (store.ts) and handed to one
 * local server process per open connection, in its environment. It goes to
 * that process and, through it, to the service: never into a generated
 * config file, a command line or a log.
 */

export type KeyedSpec = Config["connections"]["keyed"][string];

const VERIFY_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 20_000;
/** What a server said on stderr before it stopped, for the error. */
const STDERR_TAIL_CHARS = 300;

/** A connection's url is not an address for a keyed one; it names the service. */
export const keyedUrl = (name: string) => `key://${name}`;

/** The keyed service a person may have meant by an address (`mcp.hevy.com`). */
export function keyedForHost(
  keyed: Record<string, KeyedSpec>,
  host: string,
): { name: string; spec: KeyedSpec } | null {
  const h = host.toLowerCase();
  for (const [name, spec] of Object.entries(keyed)) {
    if (spec.hosts.some((x) => h === x.toLowerCase() || h.endsWith(`.${x.toLowerCase()}`))) {
      return { name, spec };
    }
  }
  return null;
}

/** What a key looks like before anything is asked of the service. */
export function plausibleKey(raw: string): string | null {
  const key = raw.trim();
  return /^[\x21-\x7e]{8,512}$/.test(key) ? key : null;
}

export type Verdict = { kind: "good" } | { kind: "refused" } | { kind: "unknown"; why: string };

/** Ask the service whether the key is good. Without a `verify`, nobody can say. */
export async function verifyKey(
  spec: KeyedSpec,
  key: string,
  fetchFn: typeof fetch = fetch,
): Promise<Verdict> {
  if (!spec.verify) return { kind: "unknown", why: "no check is configured" };
  try {
    const res = await fetchFn(spec.verify.url, {
      headers: { [spec.verify.header]: key, accept: "application/json" },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      redirect: "error",
    });
    await res.body?.cancel();
    if (res.ok) return { kind: "good" };
    if (res.status === 401 || res.status === 403) return { kind: "refused" };
    return { kind: "unknown", why: `${new URL(spec.verify.url).host} answered HTTP ${res.status}` };
  } catch (err) {
    return { kind: "unknown", why: (err as Error).message };
  }
}

/** Start the connection's server with its key and speak MCP to it. */
export async function openKeyed(
  store: ConnectionStore,
  conn: Connection,
  spec: KeyedSpec | null | undefined,
  clientName: string,
): Promise<Remote> {
  if (!spec) {
    throw new Error(`[connections.keyed.${conn.name}] is no longer in the config`);
  }
  const key = store.get(conn.id)?.accessToken;
  if (!key) throw new Error(`no key is saved for ${conn.name}`);
  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args,
    env: { ...getDefaultEnvironment(), ...spec.env, [spec.key_env]: key },
    stderr: "pipe",
  });
  let said = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    said = (said + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
  });
  const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: START_TIMEOUT_MS });
  } catch (err) {
    await client.close().catch(() => {});
    const tail = said.split(key).join("[key]").trim();
    throw new Error(`${spec.label}'s server did not start: ${tail || (err as Error).message}`);
  }
  return {
    client,
    transport: "stdio",
    instructions: client.getInstructions()?.slice(0, 4_000) ?? null,
    hidden: new Set(spec.hide_tools),
    close: () => client.close(),
  };
}

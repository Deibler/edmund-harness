import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { KeyedSpec } from "./keyed.ts";
import { serverNameOf } from "./remote.ts";
import { ConnectionStore } from "./store.ts";

/**
 * A conversation's own servers, in the shape a worker's MCP config takes.
 *
 * Each is the bridge (bridge.ts) started for one connection. The entry names
 * the connection and the conversation and holds no address and no token, so
 * the generated file says nothing a person could use.
 *
 * A connection waiting for its first sign-in is not loaded: it has no tools
 * to show. One whose login has died stays loaded, with the tools it had, so
 * that calling one is how the model learns to send a fresh link.
 */

// Anchored on this file, as src/model/mcp-config.ts anchors the tool server:
// a worker's cwd is its sandbox. tests/connections-servers.test.ts fails if
// the bridge is not where this says.
export const BRIDGE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "bridge.ts");

const stores = new Map<string, ConnectionStore>();

/** One open store per data folder for a long-lived process (the daemon asks every turn). */
export function sharedStore(dataDir: string): ConnectionStore {
  const key = resolve(dataDir);
  let store = stores.get(key);
  if (!store) {
    store = new ConnectionStore(key);
    stores.set(key, store);
  }
  return store;
}

export type SessionServers = {
  servers: Record<string, { command: string; args: string[] }>;
  /** Changes when the set of loaded connections does; empty when there are none.
   *  Part of a warm worker's identity, so a new connection starts a new worker. */
  fingerprint: string;
};

export function sessionServers(
  store: ConnectionStore,
  sessionKey: string,
  opts: {
    dataDir: string;
    bun: string;
    allowPrivate: boolean;
    clientName: string;
    keyed?: Record<string, KeyedSpec>;
  },
): SessionServers {
  // A keyed connection whose service has left the config has no way to start.
  const loaded = store
    .forSession(sessionKey)
    .filter((c) => c.status !== "pending" && (c.auth !== "key" || opts.keyed?.[c.name]));
  const servers: SessionServers["servers"] = {};
  // Absolute: the bridge is started from the worker's sandbox, not from here.
  const dataFolder = resolve(opts.dataDir);
  for (const conn of loaded) {
    servers[serverNameOf(conn)] = {
      command: opts.bun,
      args: [
        BRIDGE_PATH,
        "--data",
        dataFolder,
        "--connection",
        conn.id,
        "--session",
        sessionKey,
        "--client-name",
        opts.clientName,
        ...(opts.allowPrivate ? ["--allow-private"] : []),
        // How to start its server: no key in it, which the bridge reads from the store.
        ...(conn.auth === "key" ? ["--keyed", JSON.stringify(opts.keyed?.[conn.name])] : []),
      ],
    };
  }
  const fingerprint =
    loaded.length === 0
      ? ""
      : createHash("sha256")
          .update(loaded.map((c) => c.id).join("\n"))
          .digest("hex")
          .slice(0, 12);
  return { servers, fingerprint };
}

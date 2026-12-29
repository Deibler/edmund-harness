import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../db/open.ts";

/**
 * Personal connections: one person's login to one MCP server, held for the
 * one conversation it was made in.
 *
 * A row is created when the person hands over an address (`connect_mcp`),
 * gains tokens when they finish signing in on the page the assistant sent
 * (dashboard/server/routes/connect.ts), and is read by the bridge that every
 * worker of that conversation starts (bridge.ts). Three processes use it: the
 * tool server, the dashboard and the bridge. Nothing is shared between
 * conversations, which is the point: `[mcp_servers]` is one login for a tier
 * of people, and this is each person's own.
 *
 * The id is random and is also what the sign-in link carries, so holding the
 * link is what lets someone sign in to that connection. It names no person.
 *
 * Tokens are kept here in the clear, as the per-person generation keys are in
 * state.db: the file is this user's alone (0600) and the bridge has to read
 * them without anyone present.
 */

type ConnectionStatus =
  /** Made, and waiting for the person to sign in. Not loaded into any turn. */
  | "pending"
  | "connected"
  /** The login stopped working and could not be renewed. Still loaded, so the
   *  model's next call is told to send a fresh sign-in link. */
  | "expired";

/** What the server said a tool is, as a turn is shown it. */
export type RemoteTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

export type OAuthClient = {
  client_id: string;
  client_secret?: string;
  [key: string]: unknown;
};

export type Connection = {
  id: string;
  sessionKey: string;
  /** Short name, unique within the conversation: the server is `acct-<name>`. */
  name: string;
  url: string;
  transport: "http" | "sse";
  /** "key": a server of [connections.keyed] started here with the person's
   *  API key, which is kept in `accessToken` and never renewed. */
  auth: "none" | "oauth" | "key";
  status: ConnectionStatus;
  createdMs: number;
  connectedMs: number | null;
  lastError: string | null;
  /** The authorization server, and what it published about itself. */
  issuer: string | null;
  asMetadata: Record<string, unknown> | null;
  /** RFC 8707 resource indicator, when the server names one. */
  resource: string | null;
  scope: string | null;
  client: OAuthClient | null;
  /** The redirect address the client was registered with. */
  clientRedirectUri: string | null;
  /** Whether the client registered itself or came from [connections.clients]. */
  clientSource: "registered" | "configured" | null;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAtMs: number | null;
  tools: RemoteTool[] | null;
  toolsAtMs: number | null;
  instructions: string | null;
};

export type OAuthFlow = {
  state: string;
  connectionId: string;
  codeVerifier: string;
  redirectUri: string;
  createdMs: number;
};

/** A sign-in that was started is good for this long. */
export const FLOW_TTL_MS = 30 * 60_000;
/** Started sign-ins kept per connection; a link tapped again makes another. */
const MAX_FLOWS_PER_CONNECTION = 5;

type Row = Record<string, string | number | null>;

const json = <T>(raw: string | number | null | undefined): T | null => {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

function fromRow(r: Row): Connection {
  return {
    id: String(r.id),
    sessionKey: String(r.session_key),
    name: String(r.name),
    url: String(r.url),
    transport: r.transport === "sse" ? "sse" : "http",
    auth: r.auth === "oauth" || r.auth === "key" ? r.auth : "none",
    status: r.status === "connected" || r.status === "expired" ? r.status : "pending",
    createdMs: Number(r.created_ms),
    connectedMs: r.connected_ms === null ? null : Number(r.connected_ms),
    lastError: (r.last_error as string | null) ?? null,
    issuer: (r.issuer as string | null) ?? null,
    asMetadata: json(r.as_metadata_json),
    resource: (r.resource as string | null) ?? null,
    scope: (r.scope as string | null) ?? null,
    client: json(r.client_json),
    clientRedirectUri: (r.client_redirect_uri as string | null) ?? null,
    clientSource:
      r.client_source === "registered" || r.client_source === "configured" ? r.client_source : null,
    accessToken: (r.access_token as string | null) ?? null,
    refreshToken: (r.refresh_token as string | null) ?? null,
    expiresAtMs: r.expires_at_ms === null ? null : Number(r.expires_at_ms),
    tools: json(r.tools_json),
    toolsAtMs: r.tools_at_ms === null ? null : Number(r.tools_at_ms),
    instructions: (r.instructions as string | null) ?? null,
  };
}

export type NewConnection = {
  sessionKey: string;
  name: string;
  url: string;
  transport?: "http" | "sse";
  auth: "none" | "oauth" | "key";
  status: ConnectionStatus;
  issuer?: string | null;
  asMetadata?: Record<string, unknown> | null;
  resource?: string | null;
  scope?: string | null;
  client?: OAuthClient | null;
  clientRedirectUri?: string | null;
  clientSource?: "registered" | "configured" | null;
};

export class ConnectionStore {
  private db: Database;

  constructor(dataDir: string) {
    const path = join(dataDir, "db", "connections.db");
    this.db = openDb(path);
    try {
      chmodSync(path, 0o600);
    } catch {}
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'http',
        auth TEXT NOT NULL,
        status TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        connected_ms INTEGER,
        last_error TEXT,
        issuer TEXT,
        as_metadata_json TEXT,
        resource TEXT,
        scope TEXT,
        client_json TEXT,
        client_redirect_uri TEXT,
        client_source TEXT,
        access_token TEXT,
        refresh_token TEXT,
        expires_at_ms INTEGER,
        refresh_lease_until_ms INTEGER,
        tools_json TEXT,
        tools_at_ms INTEGER,
        instructions TEXT,
        UNIQUE(session_key, name)
      );
      CREATE INDEX IF NOT EXISTS connections_session ON connections(session_key);
      CREATE TABLE IF NOT EXISTS oauth_flows (
        state TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        created_ms INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  create(input: NewConnection, now = Date.now()): Connection {
    // Hex, so the request log's rule for hiding link credentials (a long
    // path segment with a digit in it) always applies to it.
    const id = randomBytes(16).toString("hex");
    this.db
      .query(
        `INSERT INTO connections(id, session_key, name, url, transport, auth, status, created_ms,
           connected_ms, issuer, as_metadata_json, resource, scope, client_json,
           client_redirect_uri, client_source)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.sessionKey,
        input.name,
        input.url,
        input.transport ?? "http",
        input.auth,
        input.status,
        now,
        input.status === "connected" ? now : null,
        input.issuer ?? null,
        input.asMetadata ? JSON.stringify(input.asMetadata) : null,
        input.resource ?? null,
        input.scope ?? null,
        input.client ? JSON.stringify(input.client) : null,
        input.clientRedirectUri ?? null,
        input.clientSource ?? null,
      );
    const made = this.get(id);
    if (!made) throw new Error("connection was not saved");
    return made;
  }

  get(id: string): Connection | null {
    const r = this.db.query("SELECT * FROM connections WHERE id = ?").get(id) as Row | null;
    return r ? fromRow(r) : null;
  }

  /** Every connection of one conversation, oldest first. */
  forSession(sessionKey: string): Connection[] {
    const rows = this.db
      .query("SELECT * FROM connections WHERE session_key = ? ORDER BY created_ms, id")
      .all(sessionKey) as Row[];
    return rows.map(fromRow);
  }

  /** What was learned about how to sign in, refreshed when a link is made again. */
  setDiscovery(
    id: string,
    d: {
      url: string;
      issuer: string;
      asMetadata: Record<string, unknown>;
      resource: string | null;
      scope: string | null;
    },
  ): void {
    this.db
      .query(
        "UPDATE connections SET url = ?, auth = 'oauth', issuer = ?, as_metadata_json = ?, resource = ?, scope = ? WHERE id = ?",
      )
      .run(d.url, d.issuer, JSON.stringify(d.asMetadata), d.resource, d.scope, id);
  }

  setClient(
    id: string,
    client: OAuthClient,
    redirectUri: string,
    source: "registered" | "configured",
  ): void {
    this.db
      .query(
        "UPDATE connections SET client_json = ?, client_redirect_uri = ?, client_source = ? WHERE id = ?",
      )
      .run(JSON.stringify(client), redirectUri, source, id);
  }

  /** A sign-in that worked: the tokens, and the connection is live. */
  saveTokens(
    id: string,
    t: { accessToken: string; refreshToken: string | null; expiresAtMs: number | null },
    now = Date.now(),
  ): void {
    this.db
      .query(
        `UPDATE connections SET access_token = ?, refresh_token = ?, expires_at_ms = ?,
           status = 'connected', connected_ms = COALESCE(connected_ms, ?), last_error = NULL,
           refresh_lease_until_ms = NULL
         WHERE id = ?`,
      )
      .run(t.accessToken, t.refreshToken, t.expiresAtMs, now, id);
  }

  /** A server that asks for no login is connected as soon as it answers. */
  markConnected(id: string, transport: "http" | "sse", now = Date.now()): void {
    this.db
      .query(
        "UPDATE connections SET status = 'connected', transport = ?, connected_ms = COALESCE(connected_ms, ?), last_error = NULL WHERE id = ?",
      )
      .run(transport, now, id);
  }

  setTransport(id: string, transport: "http" | "sse"): void {
    this.db.query("UPDATE connections SET transport = ? WHERE id = ?").run(transport, id);
  }

  /** The login is dead: the tokens go, the row and its tool list stay. */
  markExpired(id: string, why: string): void {
    this.db
      .query(
        "UPDATE connections SET status = 'expired', access_token = NULL, refresh_token = NULL, expires_at_ms = NULL, refresh_lease_until_ms = NULL, last_error = ? WHERE id = ? AND status != 'pending'",
      )
      .run(why.slice(0, 500), id);
  }

  setError(id: string, why: string | null): void {
    this.db
      .query("UPDATE connections SET last_error = ? WHERE id = ?")
      .run(why ? why.slice(0, 500) : null, id);
  }

  saveTools(id: string, tools: RemoteTool[], instructions: string | null, now = Date.now()): void {
    this.db
      .query(
        "UPDATE connections SET tools_json = ?, tools_at_ms = ?, instructions = ? WHERE id = ?",
      )
      .run(JSON.stringify(tools), now, instructions, id);
  }

  /**
   * Take the right to renew this connection's token for `forMs`. Several
   * processes hold the same login (a worker's bridge, a sub-turn's, the
   * dashboard), and a server that rotates refresh tokens accepts each one
   * once: two renewals at the same moment would leave one of them holding a
   * token that is already dead. False when another process has it.
   */
  takeRefreshLease(id: string, forMs: number, now = Date.now()): boolean {
    const r = this.db
      .query(
        "UPDATE connections SET refresh_lease_until_ms = ? WHERE id = ? AND (refresh_lease_until_ms IS NULL OR refresh_lease_until_ms < ?)",
      )
      .run(now + forMs, id, now);
    return r.changes === 1;
  }

  releaseRefreshLease(id: string): void {
    this.db.query("UPDATE connections SET refresh_lease_until_ms = NULL WHERE id = ?").run(id);
  }

  delete(id: string): boolean {
    this.db.query("DELETE FROM oauth_flows WHERE connection_id = ?").run(id);
    return this.db.query("DELETE FROM connections WHERE id = ?").run(id).changes === 1;
  }

  /** Everything one conversation connected, for "erase everything". */
  deleteForSession(sessionKey: string): number {
    const mine = this.forSession(sessionKey);
    for (const c of mine) this.delete(c.id);
    return mine.length;
  }

  // --- sign-ins in progress ---------------------------------------------------

  startFlow(
    flow: { connectionId: string; codeVerifier: string; redirectUri: string },
    now = Date.now(),
  ): string {
    const state = randomBytes(24).toString("base64url");
    this.db.query("DELETE FROM oauth_flows WHERE created_ms < ?").run(now - FLOW_TTL_MS);
    this.db
      .query(
        "INSERT INTO oauth_flows(state, connection_id, code_verifier, redirect_uri, created_ms) VALUES (?,?,?,?,?)",
      )
      .run(state, flow.connectionId, flow.codeVerifier, flow.redirectUri, now);
    // The newest few only: the link can be tapped any number of times.
    this.db
      .query(
        `DELETE FROM oauth_flows WHERE connection_id = ? AND state NOT IN (
           SELECT state FROM oauth_flows WHERE connection_id = ? ORDER BY created_ms DESC, rowid DESC LIMIT ?
         )`,
      )
      .run(flow.connectionId, flow.connectionId, MAX_FLOWS_PER_CONNECTION);
    return state;
  }

  /** Whose sign-in a callback belongs to. It is left where it is. */
  flowOwner(state: string): string | null {
    const r = this.db
      .query(
        `SELECT c.session_key AS owner FROM oauth_flows f
           JOIN connections c ON c.id = f.connection_id WHERE f.state = ?`,
      )
      .get(state) as { owner: string } | null;
    return r?.owner ?? null;
  }

  /** The sign-in a callback belongs to. It is taken, so a code is spent once. */
  takeFlow(state: string, now = Date.now()): OAuthFlow | null {
    const r = this.db
      .query("DELETE FROM oauth_flows WHERE state = ? RETURNING *")
      .get(state) as Row | null;
    if (!r) return null;
    if (Number(r.created_ms) < now - FLOW_TTL_MS) return null;
    return {
      state: String(r.state),
      connectionId: String(r.connection_id),
      codeVerifier: String(r.code_verifier),
      redirectUri: String(r.redirect_uri),
      createdMs: Number(r.created_ms),
    };
  }
}

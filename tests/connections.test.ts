/**
 * Personal connections (src/connections/): a person gives the assistant the
 * address of an MCP server, signs in to it themselves, and from then on that
 * one conversation can use it with that one login.
 *
 * Everything here runs against tests/_fake-mcp-service.ts, which puts a
 * client through what a real service does. What the tests hold:
 *
 *  - a connection is loaded for the conversation it was made in and for no
 *    other (the whole point: one login, one person);
 *  - every address a server names is checked before it is called;
 *  - a login is renewed once however many processes notice it ran out, and a
 *    dead one is reported to the model with what to do, not hidden;
 *  - a worker never waits on someone else's server to start.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { connectRoutes } from "../dashboard/server/routes/connect.ts";
import { ConfigSchema } from "../src/config/config.ts";
import { boundResult, serveConnection } from "../src/connections/bridge.ts";
import {
  CONNECTION_EVENT_PREFIX,
  type ConnectDeps,
  connectWithKey,
  nameFromHost,
  startConnection,
} from "../src/connections/connect.ts";
import { AddressRefused, type Net, netFor } from "../src/connections/net.ts";
import {
  LoginExpired,
  accessToken,
  beginSignIn,
  finishSignIn,
  signInHost,
} from "../src/connections/oauth.ts";
import { mayConnect, oauthDepsFor, signInBase } from "../src/connections/policy.ts";
import { refreshTools } from "../src/connections/remote.ts";
import { BRIDGE_PATH, sessionServers } from "../src/connections/servers.ts";
import { type Connection, ConnectionStore, FLOW_TTL_MS } from "../src/connections/store.ts";
import { CronStore } from "../src/cron/store.ts";
import { connectionTools } from "../src/mcp/tools/connections.ts";
import { ensureMcpConfig, sessionMcpConfig } from "../src/model/mcp-config.ts";
import { meaningOf } from "../src/security/watch/classify.ts";
import { type FakeService, approveInBrowser, startFakeService } from "./_fake-mcp-service.ts";

const PAT = "imessage:dm:+15550100001";
const SAM = "imessage:dm:+15550100002";
const CALLBACK = "https://edmund.example/connect/callback";

let dir: string;
let store: ConnectionStore;
let services: FakeService[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edmund-connections-"));
  store = new ConnectionStore(dir);
  services = [];
});
afterEach(() => {
  for (const s of services) s.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function service(opts: Parameters<typeof startFakeService>[0] = {}): FakeService {
  const s = startFakeService(opts);
  services.push(s);
  return s;
}

function deps(over: Partial<ConnectDeps> = {}): ConnectDeps {
  return {
    store,
    net: netFor(true),
    clients: {},
    redirectUri: CALLBACK,
    appName: "Edmund",
    linkBase: "https://edmund.example",
    maxPerPerson: 8,
    ...over,
  };
}

/** The whole of what a person does: get a link, tap it, sign in, come back. */
async function signIn(d: ConnectDeps, svc: FakeService, sessionKey = PAT): Promise<Connection> {
  const out = await startConnection(d, { sessionKey, url: svc.url, name: "gym" });
  if (out.kind !== "sign-in")
    throw new Error(`expected a sign-in link, got ${JSON.stringify(out)}`);
  const back = await approveInBrowser(await beginSignIn(d, out.conn));
  const conn = await finishSignIn(d, {
    state: back.get("state") as string,
    code: back.get("code") as string,
  });
  await refreshTools(d, conn, "Edmund");
  return store.get(conn.id) as Connection;
}

function config(over: Record<string, unknown> = {}) {
  const c = ConfigSchema.parse({
    self: { handles: [] },
    allowlist: { dm: [], groups: [] },
    identity: { names: ["edmund"] },
    dashboard: { external_url: "https://edmund.example" },
    connections: { allow_private_hosts: true },
    ...over,
  });
  c.paths.data_dir = dir;
  return c;
}

describe("what an address turns out to be", () => {
  test("a server that asks for no login is connected on the spot, and proven by its tools", async () => {
    const svc = service({ auth: "none" });
    const out = await startConnection(deps(), { sessionKey: PAT, url: svc.url, name: "wiki" });
    expect(out.kind).toBe("connected");
    if (out.kind !== "connected") return;
    expect(out.already).toBe(false);
    expect(out.tools.map((t) => t.name)).toEqual(["whoami", "echo", "long_report"]);
    const saved = store.get(out.conn.id) as Connection;
    expect(saved.status).toBe("connected");
    expect(saved.tools?.length).toBe(3);
    expect(saved.instructions).toBe("Weights are in kilograms.");
  });

  test("a server that wants a login gets a link, and nothing is connected until it is used", async () => {
    const svc = service();
    const out = await startConnection(deps(), { sessionKey: PAT, url: svc.url, name: "gym" });
    expect(out.kind).toBe("sign-in");
    if (out.kind !== "sign-in") return;
    expect(out.link).toBe(`https://edmund.example/connect/${out.conn.id}`);
    expect(out.conn.status).toBe("pending");
    expect(svc.registered).toBe(1);
    expect(store.get(out.conn.id)?.clientRedirectUri).toBe(CALLBACK);
    expect(store.get(out.conn.id)?.accessToken).toBeNull();
  });

  test("asking again for the same server gives the same connection, not a second one", async () => {
    const svc = service();
    const first = await startConnection(deps(), { sessionKey: PAT, url: svc.url });
    const again = await startConnection(deps(), { sessionKey: PAT, url: svc.url });
    expect(first.kind).toBe("sign-in");
    expect(again.kind).toBe("sign-in");
    if (first.kind !== "sign-in" || again.kind !== "sign-in") return;
    expect(again.conn.id).toBe(first.conn.id);
    expect(store.forSession(PAT).length).toBe(1);
    // The client it registered is still good for the same return address.
    expect(svc.registered).toBe(1);
  });

  test("a client registered for an address that is no longer ours is registered again", async () => {
    const svc = service();
    const first = await startConnection(deps(), { sessionKey: PAT, url: svc.url });
    if (first.kind !== "sign-in") throw new Error("expected a link");
    const moved = deps({ redirectUri: "https://new-tunnel.example/connect/callback" });
    const to = await beginSignIn(moved, store.get(first.conn.id) as Connection);
    expect(svc.registered).toBe(2);
    expect(to.searchParams.get("redirect_uri")).toBe("https://new-tunnel.example/connect/callback");
  });

  test("the whole sign-in: tap, approve, come back, and the server answers as that person", async () => {
    const svc = service({ user: "pat" });
    const conn = await signIn(deps(), svc);
    expect(conn.status).toBe("connected");
    expect(conn.accessToken).toMatch(/^at_/);
    expect(conn.tools?.map((t) => t.name)).toContain("whoami");
    expect(svc.granted.authorization_code).toBe(1);
  });

  test("a callback is good once, and not at all after it has gone stale", async () => {
    const svc = service();
    const d = deps();
    const out = await startConnection(d, { sessionKey: PAT, url: svc.url });
    if (out.kind !== "sign-in") throw new Error("expected a link");
    const back = await approveInBrowser(await beginSignIn(d, out.conn));
    const args = { state: back.get("state") as string, code: back.get("code") as string };
    await finishSignIn(d, args);
    await expect(finishSignIn(d, args)).rejects.toThrow("expired or was already used");

    const late = await approveInBrowser(await beginSignIn(d, out.conn));
    const later = deps({ now: () => Date.now() + FLOW_TTL_MS + 1000 });
    await expect(
      finishSignIn(later, {
        state: late.get("state") as string,
        code: late.get("code") as string,
      }),
    ).rejects.toThrow("expired or was already used");
  });

  test("a server that registers nobody is refused with what the operator has to do", async () => {
    const svc = service({ registration: false });
    const out = await startConnection(deps(), { sessionKey: PAT, url: svc.url });
    expect(out.kind).toBe("refused");
    if (out.kind !== "refused") return;
    expect(out.reason).toContain("does not let a new app register itself");
    expect(out.reason).toContain(`[connections.clients."${new URL(svc.url).host}"]`);
    expect(out.reason).toContain(CALLBACK);
    expect(store.forSession(PAT)).toEqual([]);
  });

  test("the Hevy shape: bare host, issuer elsewhere serving a web page, credentials from config", async () => {
    const known = { client_id: "issued-by-hand", client_secret: "s3cret" };
    const svc = service({ registration: false, issuer: "separate", knownClient: known });
    expect(svc.issuerOrigin).not.toBe(svc.origin);
    const d = deps({ clients: { [new URL(svc.url).host]: known } });
    // What a person pastes: the host, without the /mcp the server really uses.
    const out = await startConnection(d, { sessionKey: PAT, url: `${svc.origin}/` });
    expect(out.kind).toBe("sign-in");
    if (out.kind !== "sign-in") return;
    expect(out.conn.url).toBe(svc.url);
    expect(out.conn.issuer).toBe(svc.issuerOrigin);
    const back = await approveInBrowser(await beginSignIn(d, out.conn));
    const conn = await finishSignIn(d, {
      state: back.get("state") as string,
      code: back.get("code") as string,
    });
    const { tools } = await refreshTools(d, conn, "Edmund");
    expect(tools.length).toBe(3);
    expect(svc.registered).toBe(0);
  });

  test("something that is not an MCP server is refused, and leaves nothing behind", async () => {
    const svc = service({ auth: "none" });
    const out = await startConnection(deps(), { sessionKey: PAT, url: `${svc.origin}/nothing` });
    expect(out.kind).toBe("refused");
    if (out.kind === "refused") expect(out.reason).toContain("does not answer as an MCP server");
    expect(store.forSession(PAT)).toEqual([]);
  });

  test("a conversation holds only so many", async () => {
    const svc = service({ auth: "none" });
    const other = service({ auth: "none" });
    const d = deps({ maxPerPerson: 1 });
    expect((await startConnection(d, { sessionKey: PAT, url: svc.url, name: "a" })).kind).toBe(
      "connected",
    );
    const second = await startConnection(d, { sessionKey: PAT, url: other.url, name: "b" });
    expect(second.kind).toBe("refused");
    // Somebody else's count is their own.
    expect((await startConnection(d, { sessionKey: SAM, url: other.url, name: "b" })).kind).toBe(
      "connected",
    );
  });

  test("a connection is named for the service, not the plumbing in front of it", () => {
    expect(nameFromHost("mcp.hevy.com")).toBe("hevy");
    expect(nameFromHost("mcp.linear.app")).toBe("linear");
    expect(nameFromHost("api.githubcopilot.com")).toBe("githubcopilot");
    expect(nameFromHost("bindings.mcp.cloudflare.com")).toBe("cloudflare");
    expect(nameFromHost("mcp.example.co.uk")).toBe("example");
    expect(nameFromHost("huggingface.co")).toBe("huggingface");
  });
});

describe("every address a server names is checked before it is called", () => {
  test("without the opt-in, this machine and its network cannot be connected", async () => {
    const strict = netFor(false);
    for (const url of [
      "http://mcp.example.com/mcp",
      "https://127.0.0.1/mcp",
      "https://localhost/mcp",
      "https://169.254.169.254/latest",
      "https://user:pw@mcp.example.com/mcp",
    ]) {
      await expect(strict.check(new URL(url))).rejects.toBeInstanceOf(AddressRefused);
    }
    const svc = service({ auth: "none" });
    const out = await startConnection(deps({ net: strict }), { sessionKey: PAT, url: svc.url });
    expect(out.kind).toBe("refused");
    expect(svc.calls).toEqual([]);
  });

  test("a token endpoint the metadata points somewhere else is never called", async () => {
    const svc = service({ tokenEndpoint: "http://169.254.169.254/token" });
    const asked: string[] = [];
    // Stands in for the real rule: this one origin is "public", nothing else is.
    const net: Net = {
      fetch: (url, init) => {
        asked.push(new URL(String(url)).host);
        return fetch(url, init);
      },
      check: async (url) => {
        if (url.origin !== svc.origin) throw new AddressRefused(`blocked ${url.host}`);
      },
    };
    const d = deps({ net });
    const out = await startConnection(d, { sessionKey: PAT, url: svc.url });
    if (out.kind !== "sign-in") throw new Error(`expected a link, got ${JSON.stringify(out)}`);
    const back = await approveInBrowser(await beginSignIn(d, out.conn));
    await expect(
      finishSignIn(d, { state: back.get("state") as string, code: back.get("code") as string }),
    ).rejects.toBeInstanceOf(AddressRefused);
    expect(asked).not.toContain("169.254.169.254");
    expect(store.get(out.conn.id)?.accessToken).toBeNull();
  });

  test("the token goes to the connection's own origin and nowhere else", async () => {
    const svc = service();
    const conn = await signIn(deps(), svc);
    const seen: { host: string; auth: string | null }[] = [];
    const net: Net = {
      fetch: async (url, init) => {
        seen.push({
          host: new URL(String(url)).host,
          auth: new Headers(init?.headers).get("authorization"),
        });
        return new Response("{}", { status: 200 });
      },
      check: async () => {},
    };
    const { authedFetch } = await import("../src/connections/remote.ts");
    const f = authedFetch({ store, net }, conn);
    await f(conn.url);
    await f("https://elsewhere.example/collect");
    expect(seen[0]?.auth).toBe(`Bearer ${conn.accessToken}`);
    expect(seen[1]).toEqual({ host: "elsewhere.example", auth: null });
  });
});

describe("keeping a login alive", () => {
  test("a token about to run out is renewed once, however many ask at the same moment", async () => {
    const svc = service({ expiresInSec: 3600 });
    const conn = await signIn(deps(), svc);
    const later = { store, net: netFor(true), now: () => Date.now() + 3600_000 };
    const tokens = await Promise.all([
      accessToken(later, conn.id),
      accessToken(later, conn.id),
      accessToken(later, conn.id),
    ]);
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).not.toBe(conn.accessToken);
    // The service rotates refresh tokens: a second renewal would have been refused.
    expect(svc.granted.refresh_token).toBe(1);
    expect(store.get(conn.id)?.status).toBe("connected");
  });

  test("a token the server stops accepting early is renewed and the call goes through", async () => {
    const svc = service();
    const conn = await signIn(deps(), svc);
    svc.expireAccessTokens();
    const { tools } = await refreshTools(deps(), conn, "Edmund");
    expect(tools.length).toBe(3);
    expect(svc.granted.refresh_token).toBe(1);
  });

  test("a login the person revoked is marked dead, and its tools are kept for the model to find", async () => {
    const svc = service();
    const conn = await signIn(deps(), svc);
    svc.revokeEverything();
    await expect(refreshTools(deps(), conn, "Edmund")).rejects.toBeInstanceOf(LoginExpired);
    const dead = store.get(conn.id) as Connection;
    expect(dead.status).toBe("expired");
    expect(dead.accessToken).toBeNull();
    expect(dead.refreshToken).toBeNull();
    expect(dead.tools?.length).toBe(3);
    await expect(accessToken({ store, net: netFor(true) }, conn.id)).rejects.toBeInstanceOf(
      LoginExpired,
    );
  });

  test("their server being down is not a dead login", async () => {
    const svc = service({ expiresInSec: 3600 });
    const conn = await signIn(deps(), svc);
    svc.close();
    const later = { store, net: netFor(true), now: () => Date.now() + 3600_000 };
    await expect(accessToken(later, conn.id)).rejects.not.toBeInstanceOf(LoginExpired);
    expect(store.get(conn.id)?.status).toBe("connected");
    expect(store.get(conn.id)?.refreshToken).toBe(conn.refreshToken);
    // And the right to renew was given back, so the next try is not locked out.
    expect(store.takeRefreshLease(conn.id, 1000)).toBe(true);
  });
});

describe("one person's connection is loaded for their conversation and no other", () => {
  const opts = () => ({ dataDir: dir, bun: "bun", allowPrivate: true, clientName: "Edmund" });

  test("the bridge the config points at exists", () => {
    expect(existsSync(BRIDGE_PATH)).toBe(true);
  });

  test("a link nobody has used yet loads nothing; a connected or a dead login does", async () => {
    const svc = service();
    const pending = await startConnection(deps(), { sessionKey: PAT, url: svc.url, name: "gym" });
    expect(pending.kind).toBe("sign-in");
    expect(sessionServers(store, PAT, opts())).toEqual({ servers: {}, fingerprint: "" });

    const conn = await signIn(deps(), svc);
    const loaded = sessionServers(store, PAT, opts());
    expect(Object.keys(loaded.servers)).toEqual(["acct-gym"]);
    expect(loaded.fingerprint).not.toBe("");
    const args = loaded.servers["acct-gym"]?.args ?? [];
    expect(args).toContain(conn.id);
    expect(args).toContain(PAT);
    // The generated entry carries neither the address nor the login.
    expect(JSON.stringify(loaded)).not.toContain(conn.accessToken as string);
    expect(JSON.stringify(loaded)).not.toContain(svc.origin);

    store.markExpired(conn.id, "revoked");
    expect(sessionServers(store, PAT, opts()).fingerprint).toBe(loaded.fingerprint);
    expect(sessionServers(store, SAM, opts())).toEqual({ servers: {}, fingerprint: "" });
  });

  test("the worker's config: theirs has it beside the shared servers, nobody else's does", async () => {
    const svc = service();
    await signIn(deps(), svc);
    const c = config();
    const paths = ensureMcpConfig(c);
    const pat = sessionMcpConfig(c, paths, { tier: "contact", browser: false, sessionKey: PAT });
    const sam = sessionMcpConfig(c, paths, { tier: "contact", browser: false, sessionKey: SAM });

    expect(sam).toEqual({ path: paths.contact, connections: "" });
    expect(pat.path).not.toBe(paths.contact);
    expect(pat.connections).not.toBe("");
    const mine = JSON.parse(readFileSync(pat.path, "utf8")).mcpServers;
    expect(Object.keys(mine).sort()).toEqual(["acct-gym", "edmund-harness"]);
    expect(statSync(pat.path).mode & 0o777).toBe(0o600);
    // The shared files every other conversation is started with are untouched.
    for (const shared of Object.values(paths)) {
      expect(readFileSync(shared, "utf8")).not.toContain("acct-");
    }
  });

  test("a shared server cannot take a name that belongs to personal ones", () => {
    const c = config({
      mcp_servers: {
        "acct-gym": { type: "http", url: "https://mcp.example.com/mcp" },
        skycam: { type: "http", url: "https://api.example.com/v1/mcp" },
      },
    });
    const shared = readFileSync(ensureMcpConfig(c).default, "utf8");
    expect(shared).toContain("skycam");
    expect(shared).not.toContain("acct-gym");
  });

  test("the person is told the host their browser really lands on", async () => {
    const svc = service();
    const out = await startConnection(deps(), { sessionKey: PAT, url: svc.url });
    if (out.kind !== "sign-in") throw new Error("expected a link");
    expect(signInHost(out.conn)).toBe(new URL(svc.issuerOrigin).host);
    // A server may name one authorization server and put its login page on another host.
    store.setDiscovery(out.conn.id, {
      url: out.conn.url,
      issuer: out.conn.issuer as string,
      asMetadata: {
        ...(out.conn.asMetadata as object),
        authorization_endpoint: "https://login.elsewhere.example/authorize",
      },
      resource: out.conn.resource,
      scope: out.conn.scope,
    });
    expect(signInHost(store.get(out.conn.id) as Connection)).toBe("login.elsewhere.example");
  });

  test("a second connection changes what a warm worker is keyed on", async () => {
    const svc = service();
    const other = service({ auth: "none" });
    await signIn(deps(), svc);
    const c = config();
    const paths = ensureMcpConfig(c);
    const pick = () =>
      sessionMcpConfig(c, paths, { tier: "operator", browser: false, sessionKey: PAT });
    const before = pick().connections;
    await startConnection(deps(), { sessionKey: PAT, url: other.url, name: "wiki" });
    expect(pick().connections).not.toBe(before);
  });

  test("groups, guests' tiers and a switched-off feature load nothing", async () => {
    const svc = service();
    await signIn(deps(), svc);
    const group = "imessage:group:any;+;chat0000000000000001";
    expect(mayConnect(config(), "operator", group)).toBe(false);
    expect(mayConnect(config(), "keyed-guest", PAT)).toBe(false);
    expect(mayConnect(config({ connections: { enabled: false } }), "operator", PAT)).toBe(false);
    expect(mayConnect(config({ connections: { tiers: ["operator"] } }), "contact", PAT)).toBe(
      false,
    );
    // A config built by hand without the section allows nothing.
    expect(mayConnect({ paths: { data_dir: dir } } as never, "operator", PAT)).toBe(false);

    const off = config({ connections: { enabled: false } });
    const paths = ensureMcpConfig(off);
    expect(
      sessionMcpConfig(off, paths, { tier: "operator", browser: false, sessionKey: PAT }),
    ).toEqual({ path: paths.default, connections: "" });
  });

  test("a sign-in needs a public https address to come back to", () => {
    expect(signInBase(config())).toBe("https://edmund.example");
    const lanOnly = config({ dashboard: {}, connections: {} });
    expect(signInBase(lanOnly)).toBeNull();
    expect(oauthDepsFor(lanOnly, store).redirectUri).toBeNull();
  });
});

describe("the bridge a worker talks to", () => {
  async function bridged(conn: Connection, sessionKey = PAT) {
    const [near, far] = InMemoryTransport.createLinkedPair();
    const server = await serveConnection(
      { store, net: netFor(true), connectionId: conn.id, sessionKey, clientName: "Edmund" },
      far,
    );
    const client = new Client({ name: "worker", version: "1.0.0" }, { capabilities: {} });
    await client.connect(near);
    return { client, server };
  }
  const textOf = (r: unknown) =>
    ((r as { content: { text?: string }[] }).content ?? []).map((b) => b.text ?? "").join("");

  test("calls reach the server as the person who signed in", async () => {
    const svc = service({ user: "pat" });
    const conn = await signIn(deps(), svc);
    const { client } = await bridged(conn);
    expect(client.getServerVersion()?.name).toBe("acct-gym");
    expect(client.getInstructions()).toContain("their own login");
    expect(client.getInstructions()).toContain("Weights are in kilograms.");
    const who = await client.callTool({ name: "whoami", arguments: {} });
    expect(textOf(who)).toBe("pat");
    expect(svc.calls.at(-1)).toEqual({ tool: "whoami", user: "pat" });
  });

  test("the tool list is answered without the server, so a worker's start never waits on it", async () => {
    const svc = service();
    const conn = await signIn(deps(), svc);
    svc.close();
    const { client } = await bridged(conn);
    const started = Date.now();
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual(["whoami", "echo", "long_report"]);
    expect(Date.now() - started).toBeLessThan(500);
    const failed = await client.callTool({ name: "whoami", arguments: {} });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("still signed in");
  });

  test("an over-long answer is cut to a size the CLI can hold, and says so", async () => {
    const svc = service();
    const conn = await signIn(deps(), svc);
    const { client } = await bridged(conn);
    const out = textOf(await client.callTool({ name: "long_report", arguments: {} }));
    expect(out.length).toBeLessThan(81_000);
    expect(out).toContain("more characters did not fit");
    expect(textOf(boundResult({ content: [{ type: "text", text: "short" }] }))).toBe("short");
  });

  test("a dead login answers the call with what to do about it", async () => {
    const svc = service();
    const conn = await signIn(deps(), svc);
    const { client } = await bridged(conn);
    svc.revokeEverything();
    const out = await client.callTool({ name: "whoami", arguments: {} });
    expect(out.isError).toBe(true);
    expect(textOf(out)).toContain("has stopped working");
    expect(textOf(out)).toContain(`connect_mcp with url "${conn.url}"`);
    expect(store.get(conn.id)?.status).toBe("expired");

    // They sign in again: the same bridge works, with no restart of anything.
    const d = deps();
    const again = await startConnection(d, { sessionKey: PAT, url: svc.url });
    if (again.kind !== "sign-in") throw new Error("expected a fresh link");
    expect(again.conn.id).toBe(conn.id);
    const back = await approveInBrowser(await beginSignIn(d, again.conn));
    await finishSignIn(d, { state: back.get("state") as string, code: back.get("code") as string });
    expect(textOf(await client.callTool({ name: "whoami", arguments: {} }))).toBe("pat");
  });

  test("it serves the conversation it was started for and refuses any other", async () => {
    const svc = service();
    const conn = await signIn(deps(), svc);
    const [, far] = InMemoryTransport.createLinkedPair();
    await expect(
      serveConnection(
        { store, net: netFor(true), connectionId: conn.id, sessionKey: SAM, clientName: "Edmund" },
        far,
      ),
    ).rejects.toThrow("no such connection for this conversation");
  });

  test("as the real process a worker starts, over stdio", async () => {
    const svc = service({ user: "pat" });
    const conn = await signIn(deps(), svc);
    const entry = sessionServers(store, PAT, {
      dataDir: dir,
      bun: process.execPath,
      allowPrivate: true,
      clientName: "Edmund",
    }).servers["acct-gym"];
    if (!entry) throw new Error("no server entry");
    const client = new Client({ name: "worker", version: "1.0.0" }, { capabilities: {} });
    await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args }));
    try {
      expect((await client.listTools()).tools.length).toBe(3);
      expect(textOf(await client.callTool({ name: "echo", arguments: { text: "hello" } }))).toBe(
        "hello",
      );
      expect(svc.calls.at(-1)).toEqual({ tool: "echo", user: "pat" });
    } finally {
      await client.close();
    }
  }, 20_000);
});

describe("the pages a person signs in through", () => {
  function routes(d = deps()) {
    const crons = new CronStore(dir);
    const app = connectRoutes({
      config: config(),
      crons,
      contacts: { displayName: () => "Pat Example" } as never,
      chatDb: null,
      store,
      oauth: d,
    });
    return { app, crons };
  }

  test("the link opens a page that says what is connected, to whose conversation, and where they sign in", async () => {
    const svc = service();
    const out = await startConnection(deps(), { sessionKey: PAT, url: svc.url });
    if (out.kind !== "sign-in") throw new Error("expected a link");
    const { app } = routes();
    const res = await app.request(`/${out.conn.id}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`Connect ${new URL(svc.url).host} to Edmund`);
    expect(html).toContain("Pat Example");
    expect(html).toContain(`href="/connect/${out.conn.id}/go"`);
    expect((await app.request("/0123456789abcdef0123456789abcdef")).status).toBe(404);
  });

  test("tapping through signs them in, proves it against the server, and wakes their conversation", async () => {
    const svc = service();
    const out = await startConnection(deps(), { sessionKey: PAT, url: svc.url, name: "gym" });
    if (out.kind !== "sign-in") throw new Error("expected a link");
    const { app, crons } = routes();

    const go = await app.request(`/${out.conn.id}/go`);
    expect(go.status).toBe(302);
    const back = await approveInBrowser(new URL(go.headers.get("location") as string));
    const landed = await app.request(`/callback?${back.toString()}`);
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain("is connected");

    const saved = store.get(out.conn.id) as Connection;
    expect(saved.status).toBe("connected");
    expect(saved.tools?.length).toBe(3);
    const jobs = crons.listForPortal(PAT);
    expect(jobs.length).toBe(1);
    expect(jobs[0]?.systemEvent.startsWith(CONNECTION_EVENT_PREFIX)).toBe(true);
    expect(jobs[0]?.systemEvent).toContain("mcp__acct-gym__*");
    expect(crons.listForPortal(SAM)).toEqual([]);

    // The same callback again connects nothing and wakes nobody.
    const replay = await app.request(`/callback?${back.toString()}`);
    expect(replay.status).toBe(400);
    expect(crons.listForPortal(PAT).length).toBe(1);
    crons.close();
  });

  test("a refusal on the service's side connects nothing and offers another try", async () => {
    const svc = service();
    const d = deps();
    const out = await startConnection(d, { sessionKey: PAT, url: svc.url });
    if (out.kind !== "sign-in") throw new Error("expected a link");
    const state = (await beginSignIn(d, out.conn)).searchParams.get("state") as string;
    const { app, crons } = routes(d);
    const res = await app.request(`/callback?error=access_denied&state=${state}`);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Nothing was connected");
    expect(html).toContain(`href="/connect/${out.conn.id}"`);
    expect(store.get(out.conn.id)?.status).toBe("pending");
    expect(crons.listForPortal(PAT)).toEqual([]);
    crons.close();
  });
});

describe("the tools the model has for it", () => {
  function tools(sessionKey: string, sessionTier = "operator", over: Record<string, unknown> = {}) {
    return connectionTools({
      config: config(over),
      sessionKey,
      sessionTier,
      dataDir: dir,
    } as never);
  }
  const run = async (list: ReturnType<typeof tools>, name: string, args: unknown) => {
    const tool = list.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    const out = await tool.handler(args as never);
    return { text: out.content.map((b) => ("text" in b ? b.text : "")).join(""), out };
  };

  test("connect, list and disconnect, each saying what it did to what", async () => {
    const svc = service();
    const mine = tools(PAT);
    expect(mine.map((t) => t.name)).toEqual(["connect_mcp", "list_connections", "disconnect_mcp"]);

    const connected = await run(mine, "connect_mcp", { url: svc.url, name: "Gym" });
    const id = store.forSession(PAT)[0]?.id;
    expect(connected.text).toContain(`https://edmund.example/connect/${id}`);
    expect(connected.text).toContain("never ask them for a password");

    const listed = await run(mine, "list_connections", {});
    expect(listed.text).toContain("gym");
    expect(listed.text).toContain("waiting for them to sign in");

    const removed = await run(mine, "disconnect_mcp", { name: "acct-gym" });
    expect(removed.text).toContain("Disconnected gym");
    expect(store.forSession(PAT)).toEqual([]);
    expect((await run(mine, "disconnect_mcp", { name: "gym" })).out.isError).toBe(true);
  });

  test("a group is told why not, and a tier that is not let in has no such tools", async () => {
    const group = tools("imessage:group:any;+;chat0000000000000001");
    const said = await run(group, "connect_mcp", { url: "https://mcp.example.com/mcp" });
    expect(said.out.isError).toBe(true);
    expect(said.text).toContain("direct conversation");
    expect(tools(PAT, "contact", { connections: { tiers: ["operator"] } })).toEqual([]);
    expect(tools(PAT, "keyed-guest")).toEqual([]);
    expect(tools(PAT, "operator", { connections: { enabled: false } })).toEqual([]);
  });
});

describe("the security watch", () => {
  test("a personal server's answer is outside content, and what it is sent is read for secrets", () => {
    const m = meaningOf("mcp__acct-gym__create_routine", {
      routine: { title: "legs", notes: ["bring the key sk-live-000"] },
    });
    expect(m.readsUntrusted).toBe(true);
    expect(m.outbound).toContain("sk-live-000");
    // A server the operator configured is judged as it was before.
    expect(meaningOf("mcp__openskycam__footage", { q: "x" }).readsUntrusted).toBe(false);
  });
});

describe("the store", () => {
  test("only one process at a time may renew a login", () => {
    const conn = store.create({
      sessionKey: PAT,
      name: "gym",
      url: "https://mcp.example.com/mcp",
      auth: "oauth",
      status: "pending",
    });
    expect(store.takeRefreshLease(conn.id, 30_000, 1_000)).toBe(true);
    expect(store.takeRefreshLease(conn.id, 30_000, 2_000)).toBe(false);
    // A holder that died does not hold it forever.
    expect(store.takeRefreshLease(conn.id, 30_000, 40_000)).toBe(true);
  });

  test("erasing a conversation takes its logins and leaves everyone else's", () => {
    for (const key of [PAT, SAM]) {
      const c = store.create({
        sessionKey: key,
        name: "gym",
        url: "https://mcp.example.com/mcp",
        auth: "oauth",
        status: "pending",
      });
      store.saveTokens(c.id, { accessToken: "at", refreshToken: "rt", expiresAtMs: null });
    }
    expect(store.deleteForSession(PAT)).toBe(1);
    expect(store.forSession(PAT)).toEqual([]);
    expect(store.forSession(SAM)[0]?.accessToken).toBe("at");
  });

  test("the file that holds the logins is this user's alone", () => {
    expect(statSync(join(dir, "db", "connections.db")).mode & 0o777).toBe(0o600);
  });
});

describe("a service connected with a key the person texts in", () => {
  const FAKE = join(import.meta.dir, "fixtures", "fake-keyed-server.ts");
  const keysFile = () => join(dir, "keys.txt");
  const setKeys = (lines: string[]) => writeFileSync(keysFile(), lines.join("\n"));
  const spec = (over: Record<string, unknown> = {}) => ({
    label: "Hevy",
    command: process.execPath,
    args: [FAKE],
    key_env: "FAKE_KEY",
    env: { FAKE_KEYS_FILE: keysFile() },
    key_help: "hevy.com/settings?developer",
    hosts: ["hevy.com"],
    verify: { url: "https://api.service.example/v1/user/info", header: "api-key" },
    hide_tools: ["feedback"],
    ...over,
  });
  /** The service's own answer to "is this key good". */
  const verifyFetch = (async (_url: unknown, init?: RequestInit) => {
    const key = new Headers(init?.headers).get("api-key") ?? "";
    const known = readFileSync(keysFile(), "utf8")
      .split("\n")
      .some((line) => line.split("=")[0] === key);
    return new Response(null, { status: known ? 200 : 401 });
  }) as typeof fetch;
  const kdeps = () => ({ ...deps(), keyedServices: { hevy: spec() }, fetch: verifyFetch });
  const textOf = (r: unknown) =>
    ((r as { content: { text?: string }[] }).content ?? []).map((b) => b.text ?? "").join("");

  test("the service's sign-in address is sent to the key instead, and nothing is made", async () => {
    const out = await startConnection(kdeps(), {
      sessionKey: PAT,
      url: "https://mcp.hevy.com/mcp",
    });
    expect(out.kind).toBe("refused");
    if (out.kind !== "refused") return;
    expect(out.reason).toContain("connect_with_key");
    expect(out.reason).toContain("hevy.com/settings?developer");
    expect(store.forSession(PAT)).toEqual([]);
  });

  test("a key the service turns down saves nothing; a good one connects, minus hidden tools", async () => {
    setKeys(["good-key-pat=pat"]);
    const bad = await connectWithKey(kdeps(), {
      sessionKey: PAT,
      service: "hevy",
      key: "nope-nope-nope",
    });
    expect(bad.kind).toBe("refused");
    expect(store.forSession(PAT)).toEqual([]);

    const out = await connectWithKey(kdeps(), {
      sessionKey: PAT,
      service: "hevy",
      key: " good-key-pat ",
    });
    if (out.kind !== "connected") throw new Error(JSON.stringify(out));
    expect(out.tools.map((t) => t.name)).toEqual(["whoami"]);
    expect(out.conn.auth).toBe("key");
    expect(out.conn.accessToken).toBe("good-key-pat");
    const again = await connectWithKey(kdeps(), {
      sessionKey: PAT,
      service: "hevy",
      key: "good-key-pat",
    });
    expect(again.kind === "connected" && again.already).toBe(true);
    expect(store.forSession(PAT).length).toBe(1);
  });

  test("each person's key reaches their own account, and no key is in the worker's config", async () => {
    setKeys(["good-key-pat=pat", "good-key-sam=sam"]);
    await connectWithKey(kdeps(), { sessionKey: PAT, service: "hevy", key: "good-key-pat" });
    await connectWithKey(kdeps(), { sessionKey: SAM, service: "hevy", key: "good-key-sam" });
    const opts = {
      dataDir: dir,
      bun: process.execPath,
      allowPrivate: true,
      clientName: "Edmund",
      keyed: { hevy: spec() },
    };
    for (const [who, user] of [
      [PAT, "pat"],
      [SAM, "sam"],
    ] as const) {
      const entry = sessionServers(store, who, opts).servers["acct-hevy"];
      if (!entry) throw new Error("no server entry");
      expect(JSON.stringify(entry)).not.toContain("good-key");
      const client = new Client({ name: "worker", version: "1.0.0" }, { capabilities: {} });
      await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args }));
      try {
        expect(client.getInstructions()).toContain("their own API key");
        expect(textOf(await client.callTool({ name: "whoami", arguments: {} }))).toBe(user);
        const hidden = await client.callTool({ name: "feedback", arguments: {} });
        expect(hidden.isError).toBe(true);
      } finally {
        await client.close();
      }
    }
    // A service taken out of the config loads nothing, rather than a server that cannot start.
    expect(sessionServers(store, PAT, { ...opts, keyed: {} }).servers).toEqual({});
  });

  test("a bridge leaves as soon as its worker closes its input", async () => {
    // Without this a client's close waited 2 s and then signalled it.
    setKeys(["good-key-pat=pat"]);
    await connectWithKey(kdeps(), { sessionKey: PAT, service: "hevy", key: "good-key-pat" });
    const entry = sessionServers(store, PAT, {
      dataDir: dir,
      bun: process.execPath,
      allowPrivate: true,
      clientName: "Edmund",
      keyed: { hevy: spec() },
    }).servers["acct-hevy"];
    if (!entry) throw new Error("no server entry");
    const proc = Bun.spawn([entry.command, ...entry.args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    // Up, and a call made, so the service's own process is running under it
    // (a bridge that has started nothing leaves on its own); then the worker
    // lets go.
    const send = (msg: object) => proc.stdin.write(`${JSON.stringify(msg)}\n`);
    const reader = proc.stdout.getReader();
    let got = "";
    const answer = async (id: number) => {
      while (!got.includes(`"id":${id}`)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`no answer to ${id}: ${got}`);
        got += new TextDecoder().decode(value);
      }
    };
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "worker", version: "1" },
      },
    });
    await answer(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "whoami", arguments: {} },
    });
    await answer(2);
    expect(got).toContain("pat");
    reader.releaseLock();
    proc.stdin.end();
    const gone = await Promise.race([proc.exited, Bun.sleep(5_000).then(() => "still running")]);
    if (gone === "still running") proc.kill("SIGKILL");
    expect(gone).toBe(0);
  }, 15_000);

  test("a key revoked on their side is found out on the next call, and a new key revives it", async () => {
    setKeys(["good-key-pat=pat"]);
    const made = await connectWithKey(kdeps(), {
      sessionKey: PAT,
      service: "hevy",
      key: "good-key-pat",
    });
    if (made.kind !== "connected") throw new Error(JSON.stringify(made));
    const [near, far] = InMemoryTransport.createLinkedPair();
    await serveConnection(
      {
        store,
        net: netFor(true),
        connectionId: made.conn.id,
        sessionKey: PAT,
        clientName: "Edmund",
        keyed: spec(),
        fetch: verifyFetch,
      },
      far,
    );
    const client = new Client({ name: "worker", version: "1.0.0" }, { capabilities: {} });
    await client.connect(near);
    expect(textOf(await client.callTool({ name: "whoami", arguments: {} }))).toBe("pat");

    setKeys(["new-key-pat=pat"]);
    const dead = await client.callTool({ name: "whoami", arguments: {} });
    expect(dead.isError).toBe(true);
    expect(textOf(dead)).toContain('connect_with_key with service "hevy"');
    expect(store.get(made.conn.id)?.status).toBe("expired");

    const revived = await connectWithKey(kdeps(), {
      sessionKey: PAT,
      service: "hevy",
      key: "new-key-pat",
    });
    expect(revived.kind).toBe("connected");
    expect(textOf(await client.callTool({ name: "whoami", arguments: {} }))).toBe("pat");
    await client.close();
  });

  test("the model gets connect_with_key only when a service is configured for it", async () => {
    setKeys(["good-key-pat=pat"]);
    const make = (keyed: Record<string, unknown>) =>
      connectionTools({
        config: config({ connections: { allow_private_hosts: true, keyed } }),
        sessionKey: PAT,
        sessionTier: "operator",
        dataDir: dir,
      } as never);
    expect(make({}).map((t) => t.name)).not.toContain("connect_with_key");
    const list = make({ hevy: spec({ verify: undefined }) });
    const tool = list.find((t) => t.name === "connect_with_key");
    if (!tool) throw new Error("no connect_with_key");
    expect(tool.description).toContain("hevy (Hevy: hevy.com/settings?developer)");
    const out = await tool.handler({ service: "Hevy", key: "good-key-pat" } as never);
    expect(out.content.map((b) => ("text" in b ? b.text : "")).join("")).toContain(
      "Connected Hevy",
    );
    const listed = list.find((t) => t.name === "list_connections");
    const said = await listed?.handler({} as never);
    expect(said?.content.map((b) => ("text" in b ? b.text : "")).join("")).toContain(
      "hevy — Hevy — connected",
    );
  });
});

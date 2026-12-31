#!/usr/bin/env bun
/**
 * The kitchen host, run by launchd (com.edmund-harness.kitchen-host). See
 * src/host.ts for why it exists.
 *
 * Every SYNC_MS it reads the registry and keeps one share server running per
 * hosted household, on that household's port with its key pinned, restarting
 * any that died (at once when one exits on its own, under the same backoff). It routes requests to them by `?key=`, runs the named tunnel
 * when its token file exists, and every CHECK_MS fetches each site through the
 * public URL, recording what it found in host.json.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { serveIdeation } from "../../../src/ideation/serve.ts";
import { IdeationStore } from "../../../src/ideation/store.ts";
import { type PageOwner, closedToBlocked } from "../../../src/sessions/blocked.ts";
import { serveShelf } from "../../../src/shelf/serve.ts";
import { shelfOwner } from "../../../src/shelf/shelf.ts";
import { withAccessLog } from "../../../src/util/access-log.ts";
import { useBlocklist } from "../../../src/util/blocklist.ts";
import { prepareDataFolder, strayDatabasesNote } from "../../../src/util/data-migrate.ts";
import { every } from "../../../src/util/every.ts";
import { defaultLogsDir } from "../../../src/util/log-files.ts";
import { installChannelSink } from "../../../src/util/log-sink.ts";
import { mountFor } from "../../../src/web/mounts.ts";
import {
  RELAY_HOST_HEADER,
  RELAY_KEY_HEADER,
  announceRouter,
  hostDecision,
  publicHostOf,
} from "../../../src/web/public-hosts.ts";
import { baseDir, getAccount } from "../src/accounts.ts";
import {
  type HostStatus,
  type Hosted,
  hosted,
  readStatus,
  route,
  writeStatus,
} from "../src/host.ts";
import { dataDir, hostPort, loadKitchenSettings, siteOrigin } from "../src/settings.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const SYNC_MS = 10_000;
const CHECK_MS = 60_000;
const CHECK_TIMEOUT_MS = 15_000;
/** A server that dies this soon after starting is failing, not finished. */
const QUICK_EXIT_MS = 10_000;

const config = loadKitchenSettings(join(ROOT, "config.toml"));
// Tests run a host against a scratch registry without touching the live one.
const origin =
  process.env.KITCHEN_SITE_ORIGIN !== undefined
    ? process.env.KITCHEN_SITE_ORIGIN || null
    : siteOrigin();
const routerPort = Number(process.env.KITCHEN_HOST_PORT) || hostPort();
/** The public name for everything that is not a kitchen page ([shelf] origin). */
const artifactsOrigin =
  process.env.EDMUND_ARTIFACTS_ORIGIN !== undefined
    ? process.env.EDMUND_ARTIFACTS_ORIGIN || null
    : config?.shelf?.origin?.trim() || null;
/** Edmund's shelf (src/shelf/): permanent links for what he hands people,
 *  served under this host because it is the one named tunnel on the machine. */
const shelfDir = process.env.EDMUND_SHELF_DIR || join(ROOT, "data", "shelf");
/** Other local servers that publish a page under a path prefix here (src/web/mounts.ts). */
const mountsDir = process.env.EDMUND_DATA_DIR || join(ROOT, "data");
/** Pages Edmund built for people (src/ideation/), at /i/<id>/. Opened on the
 *  first such request, so a host that never serves one creates nothing. */
let ideations: IdeationStore | null = null;
const server = join(ROOT, "skills", "instant-share", "scripts", "secure_server.py");
const shareConfig = join(baseDir(), "host-share");
mkdirSync(shareConfig, { recursive: true, mode: 0o700 });
const tokenFile = join(dataDir(), "secrets", "kitchen-tunnel-token");

// launchd keeps what this process prints (kitchen-host.log). The channels get
// what it never printed: every request that reaches the public address.
const strayDatabases = prepareDataFolder(dataDir());
if (strayDatabases.length > 0) console.warn(strayDatabasesNote(strayDatabases));
installChannelSink(defaultLogsDir(), "public-router");

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

type Child = { h: Hosted; proc: Subprocess; started: number; quickExits: number; retryAt: number };
const children = new Map<string, Child>();
let current: Hosted[] = [];
const previous = readStatus();
const status: HostStatus = {
  updatedAt: new Date().toISOString(),
  origin,
  tunnel: { pid: null, restarts: 0 },
  households: previous?.households ?? {},
};

/**
 * A share server still holding this port from before (the host was killed
 * outright, so its children outlived it) would make every start fail. Only a
 * share server is cleared; anything else on the port is left and reported.
 */
function freePort(port: number): void {
  const lsof = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]);
  for (const pid of lsof.stdout.toString().split("\n").filter(Boolean).map(Number)) {
    const ps = Bun.spawnSync(["/bin/ps", "-o", "command=", "-p", String(pid)]);
    if (ps.stdout.toString().includes("secure_server.py")) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It went by itself, between being listed and this.
      }
      log(`cleared a leftover share server (pid ${pid}) from :${port}`);
    } else {
      log(`:${port} is held by something else (pid ${pid}); that household cannot start`);
    }
  }
}

function start(h: Hosted, quickExits = 0): Child {
  if (!children.get(h.id) || children.get(h.id)?.proc.exitCode !== null) freePort(h.port);
  const proc = Bun.spawn(["python3", server, h.artifact, String(h.port), "0"], {
    env: {
      ...process.env,
      INSTANT_SHARE_TOKEN: h.key,
      INSTANT_SHARE_ARTIFACT_ID: `kitchen-${h.id}`,
      INSTANT_SHARE_CONFIG_DIR: shareConfig,
      // A household's page lies in one member's folder and is all of theirs:
      // the router below asks whose it is, so the share server must not.
      INSTANT_SHARE_OWNER_CHECKED: "1",
      INSTANT_SHARE_ADMIN_PASSWORD: config?.instant_share?.admin_password ?? "",
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  log(`started ${h.id} on :${h.port} pid=${proc.pid}`);
  // A server that dies is brought back now, not at the next sync up to 10 s
  // later, while the page answers "restarting". The backoff in sync still
  // holds a server that keeps dying; one this host stopped is not its child
  // any more by the time it exits.
  void proc.exited.then(() => {
    if (children.get(h.id)?.proc === proc) setTimeout(sync, 250);
  });
  return { h, proc, started: Date.now(), quickExits, retryAt: 0 };
}

const same = (a: Hosted, b: Hosted) =>
  a.artifact === b.artifact && a.key === b.key && a.port === b.port;

/** Bring the running servers in line with the registry. */
function sync(): void {
  try {
    current = hosted();
  } catch (e) {
    log(`could not read the registry: ${(e as Error).message}`);
    return;
  }
  const now = Date.now();
  for (const h of current) {
    const c = children.get(h.id);
    if (c && same(c.h, h) && c.proc.exitCode === null && !c.proc.killed) continue;
    if (c && same(c.h, h) && now < c.retryAt) continue;
    if (c && !same(c.h, h)) c.proc.kill();
    if (!existsSync(join(h.artifact, "index.html"))) {
      status.households[h.id] = {
        ...blank(h),
        lastError: { at: new Date().toISOString(), why: `${h.artifact} has no index.html` },
      };
      continue;
    }
    // A server that keeps dying at once backs off to a minute between tries.
    const died = c && same(c.h, h) ? c : null;
    const quick = died && now - died.started < QUICK_EXIT_MS ? died.quickExits + 1 : 0;
    if (died) log(`${h.id} server exited (code ${died.proc.exitCode}); restarting`);
    const next = start(h, quick);
    if (quick >= 3) next.retryAt = now + 60_000;
    children.set(h.id, next);
    setTimeout(() => void check(h), 2_000);
  }
  for (const [id, c] of children) {
    if (!current.some((h) => h.id === id)) {
      c.proc.kill();
      children.delete(id);
      delete status.households[id];
      log(`stopped ${id}: no longer hosted`);
    }
  }
  for (const h of current) {
    const s = entry(h);
    s.port = h.port;
    s.pid = children.get(h.id)?.proc.pid ?? null;
  }
  status.updatedAt = new Date().toISOString();
  writeStatus(status);
}

function blank(h: Hosted) {
  return { port: h.port, pid: null, lastOk: null, lastError: null };
}

/** This household's entry in the status, created on first use. */
function entry(h: Hosted) {
  status.households[h.id] ??= blank(h);
  return status.households[h.id]!;
}

/** Fetch the page the way a household would, and record what came back. */
async function check(h: Hosted): Promise<void> {
  const base = origin ?? `http://127.0.0.1:${routerPort}`;
  const at = new Date().toISOString();
  const s = entry(h);
  try {
    const res = await fetch(`${base}/?key=${h.key}`, {
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    const body = await res.text();
    if (res.ok && body.includes("<html")) s.lastOk = at;
    else s.lastError = { at, why: `HTTP ${res.status}` };
  } catch (e) {
    s.lastError = { at, why: (e as Error).message };
  }
  status.updatedAt = new Date().toISOString();
  writeStatus(status);
}

/* ── the router ──────────────────────────────────────────────────────────── */

// Where the portal's listener finds this router, and the key that proves a
// request came from it.
const relay = announceRouter(mountsDir, routerPort);
// Addresses the security watch blocked are refused at this door too.
useBlocklist(join(mountsDir, "watch", "blocked.json"));

Bun.serve({
  hostname: "127.0.0.1",
  port: routerPort,
  // Bun drops a request after 10 s by default. A mounted page (the printer's)
  // can be slower than that while its process is busy, and the person sees
  // a page that never loads.
  idleTimeout: 60,
  fetch: withAccessLog(
    { name: "public-router", closed: closedToBlocked(ownersOf) },
    async (req: Request) => {
      const url = new URL(req.url);
      const place = placeOf(url);
      // Each public name serves only its own (src/web/public-hosts.ts).
      const decision = hostDecision({
        host: publicHostOf(req, relay.relayKey).host,
        method: req.method,
        accept: req.headers.get("accept"),
        surface: place.surface,
        pathAndQuery: url.pathname + url.search,
        kitchenOrigin: origin,
        artifactsOrigin,
      });
      if (decision.action === "redirect") return Response.redirect(decision.to, 307);
      if (decision.action === "refuse") return new Response("Not found", { status: 404 });

      // The order is the one placeOf decides in: the shelf, a built page, a
      // mount, and only then a household's site.
      const shelf = serveShelf(req, shelfDir);
      if (shelf) return shelf;
      if (place.ideation) {
        const page = serveIdeation(req, mountsDir, builtPages());
        if (page) return page;
      }
      if (place.mounted)
        return forward(req, url, place.mounted, "This page is restarting. Try again in a minute.");
      if (!place.site) return new Response("Not found", { status: 404 });
      return forward(
        req,
        url,
        place.site.port,
        "This kitchen page is restarting. Try again in a minute.",
      );
    },
    { relayed: (req) => publicHostOf(req, relay.relayKey).relayed },
  ),
});

function builtPages(): IdeationStore {
  ideations ??= new IdeationStore(mountsDir);
  return ideations;
}

/**
 * The people a page here belongs to. A household's site is all its members'.
 * What is mounted is asked by the server it is mounted from.
 */
function ownersOf(url: URL): PageOwner {
  const [, kind, id = ""] = url.pathname.split("/");
  if (kind === "shelf") return shelfOwner(shelfDir, id);
  if (kind === "i") return builtPages().get(id)?.sessionKey;
  const { site } = placeOf(url);
  return site && getAccount(site.id)?.members;
}

/**
 * Whose a path is. The shelf, a built page and a mount come first, and a path
 * that is one of those is never looked up as a household's site: a mount
 * could otherwise be shadowed by a kitchen that happens to share its name.
 */
function placeOf(url: URL) {
  const ideation = url.pathname === "/i" || url.pathname.startsWith("/i/");
  const mounted = mountFor(mountsDir, url.pathname);
  const artifact = url.pathname.startsWith("/shelf/") || ideation || mounted !== null;
  const site = artifact ? null : route(url, current);
  const surface: "artifact" | "kitchen" | "none" = artifact
    ? "artifact"
    : site
      ? "kitchen"
      : "none";
  return { ideation, mounted, site, surface };
}

async function forward(req: Request, url: URL, port: number, down: string): Promise<Response> {
  const headers = new Headers(req.headers);
  headers.delete("host");
  // The key stays between the two harness servers; a mounted page never sees it.
  headers.delete(RELAY_KEY_HEADER);
  headers.delete(RELAY_HOST_HEADER);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      redirect: "manual",
      decompress: false,
    } as RequestInit);
    return new Response(res.body, { status: res.status, headers: res.headers });
  } catch {
    return new Response(down, { status: 502 });
  }
}
log(`router on 127.0.0.1:${routerPort}, publishing at ${origin ?? "(no site_origin set)"}`);

/* ── the tunnel ──────────────────────────────────────────────────────────── */

let tunnel: Subprocess | null = null;
function runTunnel(): void {
  if (!existsSync(tokenFile)) {
    log(`no ${tokenFile}; serving locally only`);
    return;
  }
  const bin = existsSync("/opt/homebrew/bin/cloudflared")
    ? "/opt/homebrew/bin/cloudflared"
    : "cloudflared";
  const started = Date.now();
  tunnel = Bun.spawn([bin, "tunnel", "--no-autoupdate", "run", "--token-file", tokenFile], {
    stdout: "ignore",
    stderr: "ignore",
  });
  status.tunnel.pid = tunnel.pid;
  log(`tunnel pid=${tunnel.pid}`);
  void tunnel.exited.then((code) => {
    status.tunnel.pid = null;
    status.tunnel.restarts++;
    const wait = Date.now() - started < 60_000 ? 30_000 : 5_000;
    log(`tunnel exited (code ${code}); restarting in ${wait / 1000}s`);
    setTimeout(runTunnel, wait);
  });
}

function shutdown(): void {
  for (const c of children.values()) c.proc.kill();
  tunnel?.kill();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

sync();
runTunnel();
every(SYNC_MS, "keep the household pages running", sync);
every(CHECK_MS, "check the household pages", () => Promise.all(current.map(check)));

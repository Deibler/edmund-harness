#!/usr/bin/env bun
/**
 * Dashboard HTTP server.
 *
 * - Hono app mounted at /api/*, PIN-gated via HMAC cookie.
 * - Serves the built Vite SPA from dashboard/web/dist in production. In dev
 *   the SPA is served by `vite` on :5173 and proxies /api → here.
 * - Reads config.toml for port/bind/pin.
 * - Opens the same SQLite DBs the daemon uses (WAL-safe concurrent readers).
 */

import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { hardenHarnessPermissions } from "../../src/boot/harden-permissions.ts";
import { loadConfig } from "../../src/config/config.ts";
import { closedToBlocked } from "../../src/sessions/blocked.ts";
import { withAccessLog } from "../../src/util/access-log.ts";
import { useBlocklist } from "../../src/util/blocklist.ts";
import { prepareDataFolder, strayDatabasesNote } from "../../src/util/data-migrate.ts";
import { installLogSink } from "../../src/util/log-sink.ts";
import { withCrowdLimit } from "../../src/web/crowd.ts";
import { isArtifactPath, readRouterAddress, relayToRouter } from "../../src/web/public-hosts.ts";
import { startChatSite } from "./chat/site.ts";
import { operatorApp } from "./operator-app.ts";
import { BRAND_MEDIA, PORTAL_DIST, REPO_ROOT, WEB_DIST } from "./places.ts";
import { publicApp } from "./public-app.ts";
import { connectRoutes } from "./routes/connect.ts";
import { LogTail } from "./services/logTail.ts";
import { pageOwner } from "./services/pageOwner.ts";
import { textsAppPath } from "./services/textsApp.ts";
import { openStores } from "./stores.ts";

async function main() {
  const config = loadConfig();
  hardenHarnessPermissions(
    REPO_ROOT,
    resolve(config.paths.data_dir),
    resolve(config.paths.logs_dir),
  );
  mkdirSync(config.paths.data_dir, { recursive: true });

  // Dashboard has its own log sink so daemon.log stays clean. Prefix makes
  // dashboard-originated lines easy to grep out later if needed.
  const strayDatabases = prepareDataFolder(resolve(config.paths.data_dir));
  // Addresses the security watch blocked are refused by the access log,
  // before a route sees them (src/util/blocklist.ts).
  useBlocklist(resolve(config.paths.data_dir, "watch", "blocked.json"));
  process.env.EDMUND_LOGS_DIR = resolve(config.paths.logs_dir);
  installLogSink(resolve(config.paths.logs_dir), "[dash] ", "dashboard.log", {
    rotate: true,
    retentionDays: config.logs.retention_days,
  });
  console.log(`[dashboard] starting on ${config.dashboard.bind}:${config.dashboard.port}`);
  if (strayDatabases.length > 0) console.warn(strayDatabasesNote(strayDatabases));

  const stores = openStores(config);
  const {
    state,
    crons,
    agents,
    alerts,
    bgJobs,
    contacts,
    chatDb,
    smsStore,
    learnedNames,
    connections,
  } = stores;
  const tail = new LogTail(resolve(config.paths.logs_dir, "daemon.log"));
  tail.start();

  // Where a person signs in to an MCP server of their own (src/connections/).
  // One set of routes for both listeners, so a sign-in started on one can
  // finish on the other.
  const connect = connectRoutes({ config, crons, contacts, chatDb, store: connections });
  const closed = closedToBlocked(pageOwner(connections));

  const app = await operatorApp(stores, { connect, tail });
  const server = Bun.serve({
    hostname: config.dashboard.bind,
    port: config.dashboard.port,
    fetch: withAccessLog({ name: "dashboard", closed }, app.fetch),
    idleTimeout: 0,
  });
  console.log(`[dashboard] ready at http://${config.dashboard.bind}:${config.dashboard.port}`);
  console.log(
    `[dashboard] web dist: ${existsSync(WEB_DIST) ? WEB_DIST : "(missing — dev mode only)"}`,
  );
  openTextsApp(config.dashboard.texts_app);

  const pub = publicApp(stores, connect);
  const publicServer = Bun.serve({
    hostname: "127.0.0.1",
    port: config.dashboard.public_port,
    // A shelf link, a built page or a mount asked for at the portal's name
    // belongs to the public router: it is handed over before any of the
    // portal's own middleware, so the answer is the router's, untouched.
    fetch: withCrowdLimit(
      "portal",
      withAccessLog({ name: "portal", closed }, (req: Request, srv: unknown) => {
        const router = isArtifactPath(resolve(config.paths.data_dir), new URL(req.url).pathname)
          ? readRouterAddress(resolve(config.paths.data_dir))
          : null;
        return router ? relayToRouter(req, router) : pub.fetch(req, srv as never);
      }),
      // A payment Stripe reports is not refused because strangers are at the door.
      { evenSo: (req) => new URL(req.url).pathname.startsWith("/pay/") },
    ),
    idleTimeout: 0,
  });
  console.log(
    `[dashboard] public user listener (portal only) on 127.0.0.1:${config.dashboard.public_port}`,
  );

  // ── The website people talk to Edmund on ([webchat], off by default) ──
  const chatSite = startChatSite({
    config,
    dataDir: config.paths.data_dir,
    chatDb,
    contacts,
    crons,
    agents,
    bgJobs,
    distDir: PORTAL_DIST,
    mediaDir: BRAND_MEDIA,
  });

  const shutdown = () => {
    console.log("[dashboard] shutting down");
    tail.stop();
    server.stop();
    publicServer.stop();
    chatSite?.stop();
    crons.close();
    state.close();
    alerts.close();
    bgJobs.close();
    smsStore?.close();
    learnedNames.close();
    chatDb.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * Open the Texts app when [dashboard].texts_app names one. `open -g` starts
 * it without bringing it forward, and does nothing to one already running,
 * so a restart of the dashboard neither steals the screen nor piles up
 * windows. A path that is not there is said once and is not an error: the
 * app is a convenience, and the page it shows is served either way.
 */
function openTextsApp(configured: string): void {
  const path = textsAppPath(configured, process.env.HOME ?? "");
  if (!path) return;
  if (!existsSync(path)) {
    console.warn(`[dashboard] texts_app is set but not there: ${path}`);
    return;
  }
  try {
    Bun.spawn(["/usr/bin/open", "-g", "-a", path], { stdout: "ignore", stderr: "ignore" });
    console.log(`[dashboard] opened ${path}`);
  } catch (err) {
    console.warn(`[dashboard] could not open ${path}: ${String(err)}`);
  }
}

main().catch((err) => {
  console.error("[dashboard] fatal", err);
  process.exit(1);
});

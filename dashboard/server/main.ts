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
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AgentStore } from "../../src/agents/store.ts";
import { AlertStore } from "../../src/alerts/store.ts";
import { BgJobStore } from "../../src/background/store.ts";
import { hardenHarnessPermissions } from "../../src/boot/harden-permissions.ts";
import { loadConfig } from "../../src/config/config.ts";
import { ConnectionStore } from "../../src/connections/store.ts";
import { CreditStore } from "../../src/credits/store.ts";
import { CronStore } from "../../src/cron/store.ts";
import { GhostPrefsStore } from "../../src/ghost/prefs.ts";
import { ChatDb } from "../../src/imessage/db.ts";
import { initRegistryFromConfig } from "../../src/integrations/registry.ts";
import { AddressBook } from "../../src/sessions/address-book.ts";
import { closedToBlocked } from "../../src/sessions/blocked.ts";
import { ContactBook } from "../../src/sessions/contacts.ts";
import { LearnedNames } from "../../src/sessions/learned-names.ts";
import { StateStore } from "../../src/sessions/store.ts";
import { SmsStore } from "../../src/sms/store.ts";
import { SpendLedger } from "../../src/spend/ledger.ts";
import { withAccessLog } from "../../src/util/access-log.ts";
import { useBlocklist } from "../../src/util/blocklist.ts";
import { prepareDataFolder, strayDatabasesNote } from "../../src/util/data-migrate.ts";
import { installLogSink } from "../../src/util/log-sink.ts";
import { withCrowdLimit } from "../../src/web/crowd.ts";
import { isArtifactPath, readRouterAddress, relayToRouter } from "../../src/web/public-hosts.ts";
import { loadOrCreateSecret } from "./auth.ts";
import { startChatSite } from "./chat/site.ts";
import { authMiddleware } from "./middleware/auth.ts";
import { originGuard, securityHeaders } from "./middleware/csrf.ts";
import { errorHandler } from "./middleware/error.ts";
import { activityRoutes } from "./routes/activity.ts";
import { agentsRoutes } from "./routes/agents.ts";
import { alertsRoutes } from "./routes/alerts.ts";
import { authRoutes } from "./routes/auth.ts";
import { bgJobsRoutes } from "./routes/bgjobs.ts";
import { brownnoseRoutes } from "./routes/brownnose.ts";
import { configRoutes } from "./routes/config.ts";
import { connectRoutes } from "./routes/connect.ts";
import { contactsRoutes } from "./routes/contacts.ts";
import { creditsRoutes } from "./routes/credits.ts";
import { cronRoutes } from "./routes/cron.ts";
import { daemonRoutes } from "./routes/daemon.ts";
import { logsRoutes } from "./routes/logs.ts";
import { mediaRoutes } from "./routes/media.ts";
import { messagesRoutes } from "./routes/messages.ts";
import { metricsRoutes } from "./routes/metrics.ts";
import { modelsRoutes } from "./routes/models.ts";
import { orchestratorRoutes } from "./routes/orchestrator.ts";
import { payRoutes } from "./routes/pay.ts";
import { peopleRoutes } from "./routes/people.ts";
import { poolRoutes } from "./routes/pool.ts";
import { portalRoutes } from "./routes/portal.ts";
import { portalStaticRoutes } from "./routes/portalStatic.ts";
import { recallRoutes } from "./routes/recall.ts";
import { recoveryRoutes } from "./routes/recovery.ts";
import { sessionsRoutes } from "./routes/sessions.ts";
import { skillsRoutes } from "./routes/skills.ts";
import { smsRoutes } from "./routes/sms.ts";
import { configureLabels, sessionLabel } from "./services/labels.ts";
import { LogTail } from "./services/logTail.ts";
import { pageOwner } from "./services/pageOwner.ts";
import { lazySmsSender } from "./services/smsSender.ts";
import { textsAppPath } from "./services/textsApp.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const WEB_DIST = resolve(REPO_ROOT, "dashboard/web/dist");
/** The USER portal SPA (bun run portal:build). Served on both listeners. */
const PORTAL_DIST = resolve(REPO_ROOT, "dashboard/user-web/dist");
const BRAND_MEDIA = resolve(REPO_ROOT, "dashboard/web/media");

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

  const secret = loadOrCreateSecret(config.paths.data_dir);
  const state = new StateStore(config.paths.data_dir);
  const crons = new CronStore(config.paths.data_dir);
  const agents = new AgentStore(config.paths.data_dir);
  const alerts = new AlertStore(config.paths.data_dir);
  const ghostPrefs = new GhostPrefsStore(config.paths.data_dir);
  const bgJobs = new BgJobStore(config.paths.data_dir);
  const addressBook = new AddressBook();
  const contacts = new ContactBook(config.contacts, addressBook);
  const chatDb = new ChatDb(config.paths.chat_db);
  // The text-message line's own records, for the Texts page. Opened only
  // when the line is on.
  const smsStore = config.sms.enabled ? new SmsStore(config.paths.data_dir) : null;
  const learnedNames = new LearnedNames(config.paths.data_dir);
  const learnedName = (h: string) => learnedNames.get(contacts.canon(h));
  // Every page names a conversation through one helper; this is what lets
  // it name one on the text-message line.
  configureLabels({ sms: smsStore, learnedName });
  const smsSender = lazySmsSender(config, smsStore);
  // Generation-credit wallets + the runner that turns recorded payments
  // into OpenRouter limits (immediately after a webhook, and on a sweep).
  const credits = new CreditStore(config.paths.data_dir);

  const tail = new LogTail(resolve(config.paths.logs_dir, "daemon.log"));
  tail.start();

  const app = new Hono();
  app.onError(errorHandler);
  app.use("*", securityHeaders());
  // State-changing API calls must come from our own origin. Registered
  // before any /api mount so the login route is covered too.
  app.use("/api/*", originGuard());
  // Nothing under /api legitimately carries a large body. Reading a body
  // before authentication is where a request-size attack lands, so the
  // limit sits in front of every route.
  app.use("/api/*", bodyLimit({ maxSize: 2 * 1024 * 1024 }));
  app.use("/pay/*", bodyLimit({ maxSize: 1024 * 1024 }));

  // /api/auth is open (login doesn't have a cookie yet).
  app.route("/api/auth", authRoutes(secret));

  // User self-service portal — standing per-user links (HMAC-gated, no
  // PIN). Sent at the bottom of every proactive message so each user can
  // tune Edmund's proactive behavior for their own chat.
  app.route(
    "/u",
    portalRoutes({
      secret,
      prefs: ghostPrefs,
      crons,
      state,
      contacts,
      chatDb,
      config,
      credits,
      spaIndexHtml: PORTAL_DIST,
    }),
  );

  // The user portal's bundles + brand art (no token needed; nothing personal).
  app.route("/", portalStaticRoutes({ distDir: PORTAL_DIST, mediaDir: BRAND_MEDIA }));

  // Stripe webhook for generation credits. Signature-gated, not PIN-gated;
  // also mounted on the public listener below, which is where Stripe
  // actually reaches it. Here it serves `stripe listen --forward-to`.
  app.route("/pay", payRoutes({ config, store: credits, crons }));

  // Where a person signs in to an MCP server of their own (src/connections/).
  // One set of routes for both listeners, so a sign-in started on one can
  // finish on the other.
  const connections = new ConnectionStore(config.paths.data_dir);
  const connect = connectRoutes({ config, crons, contacts, chatDb, store: connections });
  const closed = closedToBlocked(pageOwner(connections));
  app.route("/connect", connect);

  // Every other /api/* route requires auth.
  const api = new Hono();
  api.use("*", authMiddleware({ secret }));
  api.route("/sessions", sessionsRoutes({ state, crons, agents, contacts, chatDb }));
  api.route(
    "/brownnose",
    brownnoseRoutes({
      state,
      prefs: ghostPrefs,
      contacts,
      chatDb,
      config,
      crons,
      // A look started from the page reads a text-message chat from the
      // line's own store, as the daemon's looks do.
      sms: smsStore ? { history: (id, limit) => smsStore.recentLines(id, limit) } : null,
    }),
  );
  // Optional operator integration. This mount is private to the PIN-gated listener.
  const wrapped = await initRegistryFromConfig(config).importModule("wrapped", "src/dashboard.ts");
  if (typeof wrapped?.wrappedRoutes === "function") {
    api.route(
      "/wrapped",
      wrapped.wrappedRoutes({
        config,
        contacts,
        chatDb,
        sms: smsStore,
        label: (key: string) => sessionLabel(key, { contacts, chatDb }),
        onStage: (message: string) => {
          tail.report("wrapped", message);
          console.log(`[wrapped] ${message}`);
        },
      }),
    );
  } else {
    api.get("/wrapped", (c) => c.json({ error: "Wrapped is not installed or enabled." }, 404));
  }
  api.route("/cron", cronRoutes({ crons, contacts, chatDb }));
  api.route("/agents", agentsRoutes({ agents, contacts, chatDb }));
  api.route("/bgjobs", bgJobsRoutes({ bgJobs, contacts, chatDb }));
  api.route("/logs", logsRoutes({ tail }));
  api.route("/config", configRoutes());
  api.route("/daemon", daemonRoutes());
  api.route("/media", mediaRoutes({ state, contacts, chatDb }));
  api.route(
    "/messages",
    messagesRoutes({
      state,
      chatDb,
      contacts,
      sms: smsStore ? { store: smsStore, sender: smsSender } : null,
    }),
  );
  api.route(
    "/activity",
    activityRoutes({ state, crons, agents, jobs: bgJobs, contacts, chatDb, tail }),
  );
  api.route("/alerts", alertsRoutes({ alerts }));
  api.route("/skills", skillsRoutes({ config, repoRoot: REPO_ROOT }));
  api.route("/models", modelsRoutes());
  api.route("/orchestrator", orchestratorRoutes({ repoRoot: REPO_ROOT }));
  api.route("/recall", recallRoutes({ config, repoRoot: REPO_ROOT }));
  api.route("/recovery", recoveryRoutes({ state, contacts, chatDb, config }));
  api.route("/people", peopleRoutes({ state, contacts, chatDb, config, repoRoot: REPO_ROOT }));
  api.route(
    "/contacts",
    contactsRoutes({
      state,
      contacts,
      sms: smsStore,
      learnedName,
      ownHandles: config.self.handles,
    }),
  );
  api.route("/pool", poolRoutes({ config }));
  api.route("/metrics", metricsRoutes({ ledger: new SpendLedger(config.paths.data_dir) }));
  api.route("/credits", creditsRoutes({ config, store: credits, state, contacts, chatDb }));
  api.route(
    "/sms",
    smsRoutes({
      config,
      store: smsStore,
      state,
      crons,
      contacts,
      learnedName,
      sender: smsSender,
    }),
  );
  app.route("/api", api);

  // SPA fallback — serve built assets. In dev the user hits Vite on :5173.
  const distExists = existsSync(WEB_DIST);
  app.get("*", async (c) => {
    if (!distExists) {
      return c.text(
        "dashboard web assets not built — run `bun run dashboard:build` or use `bun run dashboard:dev`",
        503,
      );
    }
    const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
    const filePath = resolve(WEB_DIST, `.${reqPath}`);
    if (existsSync(filePath) && filePath.startsWith(WEB_DIST)) {
      // Content-Type must be set in the init here. securityHeaders() calls
      // c.header() after next(), which rebuilds the Response and drops the
      // type Bun.file() infers on its own; the nosniff header it adds then
      // stops the browser recovering, so index.html renders as text and the
      // module script never executes. Derived from the file so new asset
      // extensions stay correct without a lookup table.
      const file = Bun.file(filePath);
      return new Response(file, { headers: { "Content-Type": file.type } });
    }
    return new Response(Bun.file(resolve(WEB_DIST, "index.html")), {
      headers: { "Content-Type": "text/html" },
    });
  });

  const server = Bun.serve({
    hostname: config.dashboard.bind,
    port: config.dashboard.port,
    fetch: withAccessLog({ name: "dashboard", closed }, app.fetch),
    idleTimeout: 0,
  });
  console.log(`[dashboard] ready at http://${config.dashboard.bind}:${config.dashboard.port}`);
  console.log(`[dashboard] web dist: ${distExists ? WEB_DIST : "(missing — dev mode only)"}`);
  openTextsApp(config.dashboard.texts_app);

  // ── Public-only listener ─────────────────────────────────────────────
  // What the standing cloudflared tunnel points at. Serves EXCLUSIVELY the
  // token-gated user surface, the per-user portal,
  // and a bare 404 for anything else. The PIN dashboard, API, and SPA are
  // not mounted here and can never be reached through the tunnel. Bound to
  // loopback: the only way in from outside is the tunnel itself.
  const pub = new Hono();
  pub.onError(errorHandler);
  pub.use("*", securityHeaders());
  pub.use("*", async (c, next) => {
    await next();
    c.header("X-Robots-Tag", "noindex, nofollow");
    c.header("Cache-Control", "no-store"); // pages carry personal data
  });
  pub.use("/pay/*", bodyLimit({ maxSize: 1024 * 1024 }));
  pub.use("/u/*", bodyLimit({ maxSize: 64 * 1024 }));
  pub.get("/robots.txt", (c) => c.text("User-agent: *\nDisallow: /\n"));
  pub.route("/", portalStaticRoutes({ distDir: PORTAL_DIST, mediaDir: BRAND_MEDIA }));
  pub.route(
    "/u",
    portalRoutes({
      secret,
      prefs: ghostPrefs,
      crons,
      state,
      contacts,
      chatDb,
      config,
      credits,
      spaIndexHtml: PORTAL_DIST,
    }),
  );
  // Stripe's webhook target: <external_url>/pay/stripe. Verified by
  // signature; an unset keys.stripe_webhook_secret rejects every call.
  pub.route("/pay", payRoutes({ config, store: credits, crons }));
  // The sign-in pages, and the address every connected server sends people
  // back to: <external_url>/connect/callback.
  pub.route("/connect", connect);
  pub.notFound((c) => c.text("not found", 404));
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

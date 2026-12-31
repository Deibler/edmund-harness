import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { initRegistryFromConfig } from "../../src/integrations/registry.ts";
import { SpendLedger } from "../../src/spend/ledger.ts";
import { authMiddleware } from "./middleware/auth.ts";
import { originGuard, securityHeaders } from "./middleware/csrf.ts";
import { errorHandler } from "./middleware/error.ts";
import { BRAND_MEDIA, PORTAL_DIST, REPO_ROOT, WEB_DIST } from "./places.ts";
import { userPortal } from "./public-app.ts";
import { activityRoutes } from "./routes/activity.ts";
import { agentsRoutes } from "./routes/agents.ts";
import { alertsRoutes } from "./routes/alerts.ts";
import { authRoutes } from "./routes/auth.ts";
import { bgJobsRoutes } from "./routes/bgjobs.ts";
import { brownnoseRoutes } from "./routes/brownnose.ts";
import { configRoutes } from "./routes/config.ts";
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
import { portalStaticRoutes } from "./routes/portalStatic.ts";
import { recallRoutes } from "./routes/recall.ts";
import { recoveryRoutes } from "./routes/recovery.ts";
import { sessionsRoutes } from "./routes/sessions.ts";
import { skillsRoutes } from "./routes/skills.ts";
import { smsRoutes } from "./routes/sms.ts";
import { sessionLabel } from "./services/labels.ts";
import type { LogTail } from "./services/logTail.ts";
import type { Stores } from "./stores.ts";

/**
 * The operator's dashboard: /api behind the PIN, the pages it serves, and
 * the few routes that carry their own key.
 */
export async function operatorApp(
  stores: Stores,
  { connect, tail }: { connect: Hono; tail: LogTail },
): Promise<Hono> {
  const {
    config,
    secret,
    state,
    crons,
    agents,
    alerts,
    ghostPrefs,
    bgJobs,
    contacts,
    chatDb,
    smsStore,
    learnedName,
    smsSender,
    credits,
  } = stores;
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
  app.route("/u", userPortal(stores));

  // The user portal's bundles + brand art (no token needed; nothing personal).
  app.route("/", portalStaticRoutes({ distDir: PORTAL_DIST, mediaDir: BRAND_MEDIA }));

  // Stripe webhook for generation credits. Signature-gated, not PIN-gated;
  // also mounted on the public listener below, which is where Stripe
  // actually reaches it. Here it serves `stripe listen --forward-to`.
  app.route("/pay", payRoutes({ config, store: credits, crons }));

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
  return app;
}

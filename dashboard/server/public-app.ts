import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { securityHeaders } from "./middleware/csrf.ts";
import { errorHandler } from "./middleware/error.ts";
import { BRAND_MEDIA, PORTAL_DIST } from "./places.ts";
import { payRoutes } from "./routes/pay.ts";
import { portalRoutes } from "./routes/portal.ts";
import { portalStaticRoutes } from "./routes/portalStatic.ts";
import type { Stores } from "./stores.ts";

/**
 * The public listener.
 *
 * What the standing cloudflared tunnel points at. Serves EXCLUSIVELY the
 * token-gated user surface, the per-user portal,
 * and a bare 404 for anything else. The PIN dashboard, API, and SPA are
 * not mounted here and can never be reached through the tunnel. Bound to
 * loopback: the only way in from outside is the tunnel itself.
 */
export function publicApp(stores: Stores, connect: Hono): Hono {
  const { config, crons, credits } = stores;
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
  pub.route("/u", userPortal(stores));
  // Stripe's webhook target: <external_url>/pay/stripe. Verified by
  // signature; an unset keys.stripe_webhook_secret rejects every call.
  pub.route("/pay", payRoutes({ config, store: credits, crons }));
  // The sign-in pages, and the address every connected server sends people
  // back to: <external_url>/connect/callback.
  pub.route("/connect", connect);
  pub.notFound((c) => c.text("not found", 404));
  return pub;
}

/** The per-user pages, which both listeners serve. */
export function userPortal(stores: Stores): Hono {
  const { secret, ghostPrefs, crons, state, contacts, chatDb, config, credits } = stores;
  return portalRoutes({
    secret,
    prefs: ghostPrefs,
    crons,
    state,
    contacts,
    chatDb,
    config,
    credits,
    spaIndexHtml: PORTAL_DIST,
  });
}

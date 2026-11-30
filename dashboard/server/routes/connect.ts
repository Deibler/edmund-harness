import { Hono } from "hono";
import type { Config } from "../../../src/config/config.ts";
import { connectedEvent } from "../../../src/connections/connect.ts";
import {
  type OAuthDeps,
  beginSignIn,
  finishSignIn,
  signInHost,
} from "../../../src/connections/oauth.ts";
import { appNameOf, oauthDepsFor } from "../../../src/connections/policy.ts";
import { refreshTools } from "../../../src/connections/remote.ts";
import { type Connection, ConnectionStore } from "../../../src/connections/store.ts";
import type { CronStore } from "../../../src/cron/store.ts";
import type { ChatDb } from "../../../src/imessage/db.ts";
import type { ContactBook } from "../../../src/sessions/contacts.ts";
import { chatIdFromKey } from "../../../src/sessions/key.ts";
import { RateLimiter } from "../../../src/web/rate-limit.ts";
import { type ConnectPage, renderConnectPage } from "../views/connectPage.ts";

/**
 * Where a person signs in to a server of their own — mounted at /connect on
 * the public listener.
 *
 *   GET /connect/:id        the page the assistant's link opens: what is being
 *                           connected, to whose conversation, and a button
 *   GET /connect/:id/go     starts one sign-in and sends the browser to the
 *                           service's own login page
 *   GET /connect/callback   where that page sends them back: the code is
 *                           traded for their tokens, the server is asked for
 *                           its tools as proof, and the conversation is woken
 *
 * The id in the link is the credential, as the portal's link is: it is random,
 * names nobody, and is sent only into the conversation it belongs to. Because
 * a link can be forwarded, the first page says whose conversation the account
 * is about to be attached to before anything is signed in to.
 *
 * Nothing is trusted from the callback but the `state` this server issued
 * minutes earlier, which is spent on use.
 */
export function connectRoutes(deps: {
  config: Config;
  crons: CronStore;
  contacts: ContactBook;
  chatDb: ChatDb | null;
  /** Injectable for tests; opened from the data folder otherwise. */
  store?: ConnectionStore;
  oauth?: OAuthDeps;
}): Hono {
  const app = new Hono();
  const store = deps.store ?? new ConnectionStore(deps.config.paths.data_dir);
  const oauth = deps.oauth ?? oauthDepsFor(deps.config, store);
  const appName = appNameOf(deps.config);
  const limiter = new RateLimiter({ max: 60, windowMs: 60_000 });

  type Ctx = Parameters<Parameters<Hono["get"]>[1]>[0];
  const clientIp = (c: Ctx): string =>
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    c.req.header("x-real-ip") ||
    "unknown";
  const page = (c: Ctx, p: ConnectPage, status: 200 | 400 | 404 | 429 | 502 = 200) =>
    c.html(renderConnectPage(p), status);
  const slowDown = (c: Ctx) =>
    page(
      c,
      {
        tag: "Slow down",
        tone: "bad",
        title: "Too many tries",
        body: ["Wait a minute and open the link again."],
      },
      429,
    );
  const gone = (c: Ctx) =>
    page(
      c,
      {
        tag: "Not found",
        tone: "bad",
        title: "This link no longer works",
        body: [`Ask ${appName} to connect it again and you will get a new one.`],
      },
      404,
    );

  /** Whose conversation this is, in words its owner recognises and a stranger learns little from. */
  const whose = (conn: Connection): string => {
    const handle = chatIdFromKey(conn.sessionKey);
    const name = deps.contacts.displayName(handle);
    if (name) return name;
    if (handle.includes("@")) return `${handle.slice(0, 2)}…@${handle.split("@")[1] ?? ""}`;
    return `the number ending ${handle.replace(/\D/g, "").slice(-4)}`;
  };
  const hostOf = (conn: Connection) => new URL(conn.url).host;

  // Registered before /:id, which would otherwise take "callback" for an id.
  app.get("/callback", async (c) => {
    if (!limiter.allow(clientIp(c))) return slowDown(c);
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const refusal = c.req.query("error");
    if (refusal || !state || !code) {
      // The sign-in this belonged to is spent either way; its link starts another.
      const flow = state ? store.takeFlow(state) : null;
      const said = (c.req.query("error_description") ?? refusal ?? "").slice(0, 300);
      return page(
        c,
        {
          tag: "Not connected",
          tone: "bad",
          title: "The sign-in was not finished",
          body: [
            said ? `The service said: ${said}` : "The service sent you back without a sign-in.",
            "Nothing was connected.",
          ],
          ...(flow
            ? { action: { label: "Try again", href: `/connect/${flow.connectionId}` } }
            : {}),
        },
        400,
      );
    }

    let conn: Connection;
    try {
      conn = await finishSignIn(oauth, { state, code });
    } catch (err) {
      console.error(`[connections] sign-in could not be completed: ${(err as Error).message}`);
      return page(
        c,
        {
          tag: "Not connected",
          tone: "bad",
          title: "The sign-in could not be completed",
          body: [
            "The service did not accept the sign-in, or this page was opened twice.",
            `Open the link ${appName} sent you and try once more.`,
          ],
        },
        400,
      );
    }

    // The proof: a token the authorization server issued says nothing about
    // whether the server itself accepts it.
    let outcome: Parameters<typeof connectedEvent>[1];
    try {
      outcome = await refreshTools(oauth, conn, appName);
    } catch (err) {
      const why = (err as Error).message.slice(0, 200);
      store.setError(conn.id, `signed in, but it did not list its tools: ${why}`);
      outcome = { error: why };
    }
    console.log(
      `[connections] ${conn.name} (${hostOf(conn)}) signed in for ${conn.sessionKey}: ${"tools" in outcome ? `${outcome.tools.length} tools` : `tools not listed (${outcome.error})`}`,
    );
    try {
      deps.crons.create({
        sessionKey: conn.sessionKey,
        systemEvent: connectedEvent(conn, outcome),
        schedule: { kind: "once", atMs: Date.now() + 2_000 },
      });
    } catch (err) {
      console.error(`[connections] could not wake ${conn.sessionKey}: ${(err as Error).message}`);
    }
    return page(c, {
      tag: "Connected",
      tone: "good",
      title: `${hostOf(conn)} is connected`,
      body: [
        "tools" in outcome
          ? `${appName} can now use it as you, in your own conversation only.`
          : `You are signed in. ${appName} could not reach ${hostOf(conn)} just now and will try again when you next ask.`,
        `You can close this page and go back to your messages. ${appName} will say so there too.`,
      ],
    });
  });

  app.get("/:id", (c) => {
    if (!limiter.allow(clientIp(c))) return slowDown(c);
    const conn = store.get(c.req.param("id"));
    if (!conn) return gone(c);
    const host = hostOf(conn);
    if (conn.auth === "none") {
      return page(c, {
        tag: "Connected",
        tone: "good",
        title: `${host} is connected`,
        body: [`It asks for no sign-in, so there is nothing to do here.`],
      });
    }
    if (conn.auth === "key") {
      return page(c, {
        tag: conn.status === "connected" ? "Connected" : "Connect",
        title: `${conn.name} connects with an API key`,
        body: ["There is no sign-in here: send the key in the conversation instead."],
      });
    }
    const signInAt = signInHost(conn);
    const connected = conn.status === "connected";
    return page(c, {
      tag: connected ? "Connected" : "Connect",
      ...(connected ? { tone: "good" as const } : {}),
      title: connected ? `${host} is connected` : `Connect ${host} to ${appName}`,
      body: [
        connected
          ? `${appName} is using **${host}** as you, in the conversation with **${whose(conn)}** and no other.`
          : `${appName} will be able to use **${host}** as you, in the conversation with **${whose(conn)}** and no other.`,
        connected
          ? "You only need to sign in again if you want to switch accounts."
          : `You sign in on ${signInAt}'s own page. ${appName} never sees your password.`,
        `If the conversation with ${whose(conn)} is not yours, close this page.`,
      ],
      ...(connected
        ? { quiet: { label: "Sign in again", href: `/connect/${conn.id}/go` } }
        : { action: { label: `Continue to ${signInAt}`, href: `/connect/${conn.id}/go` } }),
    });
  });

  app.get("/:id/go", async (c) => {
    if (!limiter.allow(clientIp(c))) return slowDown(c);
    const conn = store.get(c.req.param("id"));
    if (!conn || conn.auth !== "oauth") return gone(c);
    try {
      const to = await beginSignIn(oauth, conn);
      return c.redirect(to.href, 302);
    } catch (err) {
      console.error(
        `[connections] could not start a sign-in for ${conn.name}: ${(err as Error).message}`,
      );
      return page(
        c,
        {
          tag: "Not connected",
          tone: "bad",
          title: "The sign-in could not be started",
          body: [
            `${hostOf(conn)} did not let ${appName} begin.`,
            `Tell ${appName} it did not work and it can look at why.`,
          ],
        },
        502,
      );
    }
  });

  return app;
}

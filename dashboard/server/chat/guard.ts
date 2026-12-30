import type { Context, Env, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { fromSomeoneSignedIn } from "../../../src/util/access-log.ts";
import { networkOf } from "../../../src/util/network-of.ts";
import { RateLimiter } from "../../../src/web/rate-limit.ts";
import type { ChatDeps, ChatEnv, GroupEnv } from "./deps.ts";

/**
 * What every request to the website passes before anything answers it.
 *
 * The site holds one person's whole conversation, so nothing here relies on a
 * single check: the cookie is out of scripts' reach and is never sent from
 * another site, the browser's own word on where a request came from is
 * checked as well, and the page may load nothing from anywhere else.
 */

const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  // Components position themselves with style attributes, and the toaster adds
  // a style element. Styles cannot run code, and scripts stay limited to ours.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HEADERS: Record<string, string> = {
  "Content-Security-Policy": PAGE_POLICY,
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=63072000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
};

/** Every response carries these; a file being served may set its own instead. */
export function pageHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(HEADERS)) {
      if (!c.res.headers.has(name)) c.header(name, value);
    }
  };
}

/** Answer only at the site's own name, over https. */
export function ownAddressOnly(origin: string): MiddlewareHandler {
  const { host, protocol } = new URL(origin);
  return async (c, next) => {
    if (c.req.header("host") !== host) return c.text("not found", 404);
    // Cloudflare says how the visitor reached it; the hop from it is loopback.
    if (protocol === "https:" && c.req.header("cf-visitor")?.includes('"http"')) {
      return c.redirect(`${origin}${c.req.path}`, 308);
    }
    return next();
  };
}

/** Refuse a request another site caused. */
export function sameOriginOnly(origin: string): MiddlewareHandler {
  return async (c, next) => {
    const reading = c.req.method === "GET" || c.req.method === "HEAD";
    const site = c.req.header("sec-fetch-site");
    // "none" is the person themselves: a file reopened from its own tab.
    const siteOk = site === undefined || site === "same-origin" || (reading && site === "none");
    const originOk = reading || c.req.header("origin") === origin;
    if (!siteOk || !originOk) return c.json({ error: "cross-origin request refused" }, 403);
    return next();
  };
}

/** Refuse a body before it is read: parsed JSON takes many times its size in memory. */
export const smallBody = (maxSize: number) =>
  bodyLimit({ maxSize, onError: (c) => c.json({ error: "That is too much at once." }, 413) });

/** A moment or an id out of an address: a whole number above nothing, or undefined. */
export const numberIn = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return value && Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

/**
 * Who a request counts against. Only the tunnel can set this header: the port
 * is loopback. An IPv6 caller counts as its /64, which is what one home or
 * office has, or as the /48 a whole customer may have.
 */
export function callerOf(c: Context, bits?: 48 | 64): string {
  return networkOf(c.req.header("cf-connecting-ip") ?? "local", bits);
}

export function limit<E extends Env = ChatEnv>(
  max: number,
  windowMs: number,
  key: (c: Context<E>) => string,
): MiddlewareHandler<E> {
  const limiter = new RateLimiter({ max, windowMs });
  return async (c, next) =>
    limiter.allow(key(c))
      ? next()
      : c.json({ error: "Too many requests. Wait a moment and try again." }, 429);
}

// --- the cookie ---

/** The `__Host-` prefix makes the browser itself insist on https, this host and no other. */
function cookieFor(origin: string): { name: string; secure: boolean } {
  const secure = origin.startsWith("https:");
  return { name: secure ? "__Host-chat" : "chat", secure };
}

export function setDeviceCookie(c: Context, deps: ChatDeps, token: string): void {
  const { name, secure } = cookieFor(deps.origin);
  setCookie(c, name, token, {
    httpOnly: true,
    secure,
    sameSite: "Strict",
    path: "/",
    maxAge: deps.config.webchat.max_days * 86_400,
  });
}

export function clearDeviceCookie(c: Context, deps: ChatDeps): void {
  const { name, secure } = cookieFor(deps.origin);
  deleteCookie(c, name, { path: "/", secure });
}

export function deviceOf(c: Context, deps: ChatDeps) {
  const token = getCookie(c, cookieFor(deps.origin).name);
  const device = token ? deps.access.deviceFor(token) : null;
  return device && stillAdmitted(deps, device.sessionKey) ? device : null;
}

/**
 * Someone who may no longer be here is signed out everywhere, not only
 * refused. While the site itself is off they are only refused: it may be back
 * in a minute, and that is no reason for everybody to need a new link. So is
 * somebody blocked, who has everything back when they are let in again.
 */
export function stillAdmitted(deps: ChatDeps, sessionKey: string, refuses = deps.refuses): boolean {
  const why = refuses(sessionKey);
  if (why === "person" || why === "lockdown") deps.access.signOut(sessionKey);
  return why === null;
}

const FORGET = { "Clear-Site-Data": '"cache", "storage"' };

/** Only a signed-in browser of someone who may still use the site goes further. */
export function signedInOnly(deps: ChatDeps): MiddlewareHandler<ChatEnv> {
  return async (c, next) => {
    const device = deviceOf(c, deps);
    if (!device) {
      // Signed out from somewhere else: what this browser kept of the conversation goes too.
      const token = getCookie(c, cookieFor(deps.origin).name);
      const dead = token !== undefined && !deps.access.deviceFor(token);
      // The cookie too: Chrome lets go of a page it holds for Back when its cookie changes.
      if (dead) clearDeviceCookie(c, deps);
      return c.json({ error: "Signed out." }, 401, dead ? FORGET : {});
    }
    fromSomeoneSignedIn(c.req.raw);
    c.set("device", device);
    return next();
  };
}

// --- a group's page ---

/** The group whose key a request has. The page sends it as a header: it is no cookie, so
 *  no other site can cause a request with it, and somebody in two groups can look at both. */
export function groupOf(c: Context, deps: ChatDeps): string | null {
  const key = /^Bearer ([\w-]{43})$/.exec(c.req.header("authorization") ?? "")?.[1];
  const group = key ? deps.access.groupOf(key) : null;
  return group && stillAdmitted(deps, group, deps.refusesGroup) ? group : null;
}

/** Only with the key of a group he answers in, and only to look. */
export function withGroupKey(deps: ChatDeps): MiddlewareHandler<GroupEnv> {
  return async (c, next) => {
    const group = groupOf(c, deps);
    if (!group) return c.json({ error: "This link has ended." }, 401);
    fromSomeoneSignedIn(c.req.raw);
    c.set("group", group);
    return next();
  };
}

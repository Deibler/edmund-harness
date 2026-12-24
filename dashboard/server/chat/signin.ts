import { type Context, Hono } from "hono";
import { chatIdFromKey } from "../../../src/sessions/key.ts";
import { RateLimiter } from "../../../src/web/rate-limit.ts";
import type { InvitationProof } from "../../../src/webchat/access.ts";
import type { ChatDeps, ChatEnv } from "./deps.ts";
import {
  callerOf,
  clearDeviceCookie,
  deviceOf,
  setDeviceCookie,
  signedInOnly,
  smallBody,
} from "./guard.ts";
import type { SignIn } from "./types.ts";

const TEN_MINUTES = 600_000;

/** Browser and system from a user agent, as the person would say them: "Chrome on Mac". */
export function browserLabel(userAgent: string): string {
  const first = (rules: Array<[RegExp, string]>, otherwise: string) =>
    rules.find(([pattern]) => pattern.test(userAgent))?.[1] ?? otherwise;
  const browser = first(
    [
      [/Edg(e|A|iOS)?\//, "Edge"],
      [/OPR\//, "Opera"],
      [/Firefox\/|FxiOS\//, "Firefox"],
      [/Chrome\/|CriOS\//, "Chrome"],
      [/Safari\//, "Safari"],
    ],
    "A browser",
  );
  const system = first(
    [
      [/iPhone/, "iPhone"],
      [/iPad/, "iPad"],
      [/Android/, "Android"],
      [/Windows/, "Windows"],
      [/Macintosh|Mac OS X/, "Mac"],
      [/CrOS/, "Chromebook"],
      [/Linux/, "Linux"],
    ],
    "",
  );
  return system ? `${browser} on ${system}` : browser;
}

/**
 * Enough of a number or an address to know it as one's own. An address is
 * given whole: any part of it left out is where a similar one can differ, and
 * whoever holds the link can open the conversation anyway.
 */
export function hinted(handle: string): string {
  return handle.includes("@") ? handle : `the number ending in ${handle.slice(-4)}`;
}

const GONE = "That one no longer works. Text Edmund and ask for a new one.";

/** The link's secret or the typed code from a request, or null when there is neither. */
async function proofIn(c: Context): Promise<InvitationProof | null> {
  const body = (await c.req.json().catch(() => null)) as {
    ticket?: unknown;
    code?: unknown;
  } | null;
  if (typeof body?.ticket === "string") return { ticket: body.ticket };
  return typeof body?.code === "string" ? { code: body.code } : null;
}

const isCode = (proof: InvitationProof | null) => proof !== null && "code" in proof;

/**
 * Tries that failed. A code is short enough to guess at, so who has failed too
 * often may not type another: by the line they are on, by the /48 that 65,000
 * of those can belong to, and everybody together. A link's secret cannot be
 * guessed. It is looked up whatever the count says, so that nobody guessing
 * from the same address, or from anywhere, can stop a real link.
 */
class FailedTries {
  private readonly line = new RateLimiter({ max: 12, windowMs: TEN_MINUTES });
  private readonly customer = new RateLimiter({ max: 60, windowMs: TEN_MINUTES });
  private readonly codes = new RateLimiter({ max: 20_000, windowMs: TEN_MINUTES });

  private tooMany(c: Context): boolean {
    return this.line.isFull(callerOf(c)) || this.customer.isFull(callerOf(c, 48));
  }

  mayType(c: Context): boolean {
    return !this.tooMany(c) && !this.codes.isFull("all");
  }

  /** Count one, and say no. */
  refuse(c: Context, proof: InvitationProof | null): Response {
    const tooMany = this.tooMany(c);
    this.line.allow(callerOf(c));
    this.customer.allow(callerOf(c, 48));
    if (isCode(proof)) this.codes.allow("all");
    return tooMany ? this.wait(c) : c.json({ error: GONE }, 403);
  }

  wait(c: Context): Response {
    return c.json({ error: "Try again in a few minutes, or use the link." }, 429);
  }
}

/** Getting in with an invitation, and getting out again. */
export function signInRoutes(deps: ChatDeps): Hono<ChatEnv> {
  const app = new Hono<ChatEnv>();
  const small = smallBody(4_096);
  const failed = new FailedTries();
  const invitedBy = (proof: InvitationProof): string | null => {
    const sessionKey = deps.access.whose(proof);
    return sessionKey && deps.refuses(sessionKey) === null ? sessionKey : null;
  };

  /** Whose conversation a link opens, to be shown before it is opened. */
  app.post("/invited", small, async (c) => {
    const proof = await proofIn(c);
    const sessionKey = proof && !isCode(proof) ? invitedBy(proof) : null;
    return sessionKey
      ? c.json({ hint: hinted(chatIdFromKey(sessionKey)) })
      : failed.refuse(c, proof);
  });

  // The page waits for a press before it calls this, so a link preview that
  // loads the address cannot use the invitation up.
  app.post("/open", small, async (c) => {
    const proof = await proofIn(c);
    // Nothing waits between asking the count and adding to it, so tries sent
    // all at once are counted one by one.
    if (isCode(proof) && !failed.mayType(c)) return failed.wait(c);
    const sessionKey = proof && invitedBy(proof);
    if (!proof || !sessionKey) return failed.refuse(c, proof);
    // Or a link from someone else would quietly move this browser, and what
    // is written next, into their conversation.
    const here = deviceOf(c, deps);
    if (here && here.sessionKey !== sessionKey) {
      return c.json(
        {
          error:
            "This browser is signed in to another conversation. Reload, sign out there, then open this again.",
        },
        409,
      );
    }
    if (deps.access.redeem(proof) !== sessionKey) return c.json({ error: GONE }, 403);
    if (here) deps.access.signOut(here.sessionKey, here.id);
    const label = browserLabel(c.req.header("user-agent") ?? "");
    // Owed before the browser is in, and sent by the daemon now or when it is
    // back: nobody waits here for a text to go out.
    if (deps.config.webchat.announce_sign_in) deps.access.oweNotice(sessionKey, label);
    setDeviceCookie(c, deps, deps.access.addDevice(sessionKey, label).token);
    void deps.door.signedIn(sessionKey, label);
    return c.json({ ok: true });
  });

  app.get("/sign-ins", signedInOnly(deps), (c) => {
    const device = c.get("device");
    const items: SignIn[] = deps.access.devices(device.sessionKey).map((d) => ({
      id: d.id,
      label: d.label,
      madeMs: d.madeMs,
      seenMs: d.seenMs,
      current: d.id === device.id,
    }));
    return c.json({ items });
  });

  /** `{ id }` ends one sign-in, `{ all: true }` every one, nothing at all this one. */
  app.post("/sign-out", signedInOnly(deps), small, async (c) => {
    const device = c.get("device");
    const body = (await c.req.json().catch(() => ({}))) as { id?: unknown; all?: unknown };
    const id = body.all === true ? undefined : typeof body.id === "string" ? body.id : device.id;
    deps.access.signOut(device.sessionKey, id);
    if (id === undefined || id === device.id) {
      clearDeviceCookie(c, deps);
      c.header("Clear-Site-Data", '"cache", "storage"');
    }
    return c.json({ ok: true });
  });

  return app;
}

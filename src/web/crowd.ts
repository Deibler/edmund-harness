import { log } from "../util/log.ts";
import { networkOf } from "../util/network-of.ts";
import { RateLimiter } from "./rate-limit.ts";

/**
 * The first thing a request from the internet meets on a public server.
 *
 * It stands outside the access log, because that log was the damage: 4,700
 * requests a second for pages that are not there were all answered, and each
 * wrote its records, until a full disk would have stopped everything here
 * (2026-12-23). What is refused is counted, and said once a minute.
 *
 * The limits are far above what people do. Opening the website from nothing
 * is about a hundred requests, so one address has room for an office of
 * people doing that in the same minute.
 */
const MINUTE = 60_000;
const PER_CALLER = 3_000;
const IN_ALL = 30_000;

type Handler<S, R> = (req: Request, server: S) => Promise<R>;

export function withCrowdLimit<S, R extends Response | undefined>(
  name: string,
  handler: Handler<S, R>,
  opts: {
    /**
     * Who is still let in when everybody together has reached the limit, so
     * that a crowd of strangers cannot shut out the people this is for.
     * Asked only then.
     */
    evenSo: (req: Request) => boolean;
    perCaller?: number;
    inAll?: number;
    now?: () => number;
  },
): Handler<S, R | Response> {
  const window = { windowMs: MINUTE, now: opts.now };
  const callers = new RateLimiter({ max: opts.perCaller ?? PER_CALLER, ...window });
  const everyone = new RateLimiter({ max: opts.inAll ?? IN_ALL, ...window });
  const refused = new Refused(name, opts.now ?? Date.now);
  return async (req, server) => {
    // Only the tunnel sets this: the port is loopback.
    const caller = networkOf(req.headers.get("cf-connecting-ip") ?? "local");
    if (callers.allow(caller) && (everyone.allow("all") || opts.evenSo(req))) {
      return handler(req, server);
    }
    refused.count(caller);
    return new Response("Too many requests. Wait a minute and try again.", {
      status: 429,
      headers: { "Retry-After": "60", "Cache-Control": "no-store" },
    });
  };
}

/** One line a minute, whatever was refused in it. */
class Refused {
  private requests = 0;
  private saidAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly server: string,
    private readonly now: () => number,
  ) {}

  count(caller: string): void {
    this.requests++;
    if (this.now() - this.saidAt < MINUTE) return;
    log.event(
      "security",
      "inbound",
      `flood on ${this.server}: ${this.requests} requests refused unread`,
      { kind: "flood", server: this.server, client: caller, requests: this.requests },
      "warn",
    );
    this.saidAt = this.now();
    this.requests = 0;
  }
}

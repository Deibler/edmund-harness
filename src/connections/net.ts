import { assertPublicUrl } from "../web/ssrf.ts";

/**
 * Every request a connection makes goes to an address somebody texted in, or
 * to one a document at that address named: the server, its metadata, the
 * place it says tokens come from. Each is checked before it is called, so a
 * server cannot point the harness at this machine or the network behind it by
 * naming `http://127.0.0.1/…` as its token endpoint.
 */

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export type Net = {
  fetch: FetchLike;
  /** Throws for an address this machine must not be made to call. */
  check: (url: URL) => Promise<void>;
};

export class AddressRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AddressRefused";
  }
}

/**
 * The checks for a deployment: https and a public address, unless
 * `[connections] allow_private_hosts` says this machine's own network is fair
 * game (a server on the LAN, and the tests' stand-in servers).
 */
export function netFor(allowPrivate: boolean, fetchImpl: FetchLike = fetch): Net {
  return {
    fetch: fetchImpl,
    check: async (url) => {
      if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) {
        throw new AddressRefused(`only https addresses can be connected (got ${url.protocol}//)`);
      }
      if (url.username || url.password) {
        throw new AddressRefused("an address with a username or password in it is not accepted");
      }
      if (allowPrivate) return;
      try {
        await assertPublicUrl(url);
      } catch (err) {
        throw new AddressRefused((err as Error).message);
      }
    },
  };
}

/**
 * A fetch that checks the address and never follows a redirect. The MCP SDK
 * follows redirects within one origin by calling its fetch again for each
 * hop, so every hop comes back through the check; one to another origin is
 * returned to it unfollowed.
 */
export function checked(net: Net, opts: { timeoutMs?: number } = {}): FetchLike {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    await net.check(url);
    const signal =
      init.signal ?? (opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined);
    return net.fetch(url, { ...init, signal, redirect: "manual" });
  };
}

const MAX_REDIRECTS = 5;

/** Where a redirect response points, or null when it is not one. */
export function redirectTarget(res: Response, from: URL): URL | null {
  if (res.status < 300 || res.status >= 400) return null;
  const location = res.headers.get("location");
  if (!location) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

/**
 * For the harness's own first look at an address: follow redirects that stay
 * on the same origin, each one checked, and hand back one that leaves it so
 * the caller can say where the server really is.
 */
export async function fetchWithinOrigin(
  fetchLike: FetchLike,
  input: URL,
  init: RequestInit = {},
): Promise<{ response: Response; url: URL }> {
  let current = input;
  for (let hop = 0; ; hop++) {
    const response = await fetchLike(current, init);
    const next = redirectTarget(response, current);
    if (!next || next.origin !== current.origin) return { response, url: current };
    if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);
    await response.body?.cancel();
    current = next;
  }
}

import type { Context } from "hono";
import { callerOf } from "../../../src/util/access-log.ts";
import { networkOf } from "../../../src/util/network-of.ts";

/**
 * Who a request counts against, for throttles. Bun hands its server to the
 * app as `c.env`, which is what knows the address a request came from. With
 * no address at all everybody is one, and nobody goes uncounted.
 */
export function clientKey(c: Context): string {
  const { ip, via } = callerOf(c.req.raw, c.env);
  return networkOf(via ?? ip ?? "unknown");
}

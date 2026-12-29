/**
 * Read a web page: the one way in, for the tool and for its background form.
 *
 * There are three ways to a page, each a different thing and not a spare of
 * the one before: ask the site, open it in a browser on this Mac, or take
 * the text somebody has stored. `SiteRoutes` says which of the first two a
 * site needs, so most reads take one step.
 */
import type { Config } from "../config/config.ts";
import { log } from "../util/log.ts";
import { type FetchResult, webFetch } from "./fetch.ts";
import { indexReader } from "./search.ts";
import { SiteRoutes } from "./site-routes.ts";

export async function readPage(
  config: Config,
  url: string,
  opts: { mode?: "markdown" | "text"; maxChars?: number } = {},
): Promise<FetchResult> {
  const result = await webFetch(url, {
    ...opts,
    readers: config.keys.brave ? [indexReader(config.keys.brave)] : [],
    routes: new SiteRoutes(config.paths.data_dir),
  });
  // Which way each page came is the number that says whether each way earns
  // its place, and `tried` whether the route was known: count them by day.
  if (result.via !== "site") {
    log.info("tool", "web_fetch read another way", {
      via: result.via,
      host: new URL(url).host,
      ...(result.capturedAt ? { copy_from: result.capturedAt } : {}),
      tried: result.tried.join("; ").slice(0, 300) || "nothing: known to need the browser",
    });
  }
  return result;
}

import type { Config } from "../config/config.ts";
import * as intSettings from "../integrations/settings.ts";
import type { PageReader } from "../web/fetch.ts";
import { cloudflareReader, makeCfClient } from "./cf-execute.ts";

/**
 * The readers `web_fetch` may ask once a site has turned a plain request
 * away, beyond the ones the fetch module has itself (the local browser, the
 * archive). Empty when no rendering service is configured.
 *
 * In a file of its own so the tool server can load it without the rest of
 * the background registry.
 */
export function pageReaders(config: Config): PageReader[] {
  const { api_token, account_id } = intSettings.cloudflare(config);
  if (!api_token || !account_id) return [];
  return [cloudflareReader(makeCfClient(api_token), account_id)];
}

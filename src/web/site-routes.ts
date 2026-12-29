/**
 * What each site needs before it gives a page: a plain request, or the browser.
 *
 * Reading used to start over on every page: ask, be refused, try the next
 * way. Over 2026-12-06 to 25, 2,279 of 3,597 reads were of a site read before,
 * and 92% of those went the way the last one had. So the way is remembered
 * and the next read starts there, with nothing refused on the way to it.
 *
 * Only sites that needed the browser are written down. A site is asked
 * plainly again after two weeks, because what a site allows changes.
 *
 * Every conversation has a tool server of its own and they share this file.
 * Two that write at once can lose a line; the next read of that site writes
 * it again.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../util/atomic-write.ts";

const REMEMBER_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_SITES = 3_000;
/** A file is given to a plain request or not at all: the browser is for pages. */
const A_FILE = /\.(pdf|json|xml|rss|atom|txt|csv|zip|png|jpe?g|gif|webp)$/i;

export class SiteRoutes {
  private readonly path: string;

  constructor(
    dataDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.path = join(dataDir, "state", "web-routes.json");
  }

  needsBrowser(url: URL): boolean {
    if (A_FILE.test(url.pathname)) return false;
    const learned = this.read()[url.host];
    return learned !== undefined && this.now() - learned < REMEMBER_MS;
  }

  /** Written when it changes, so a read that went as expected costs no write. */
  learn(url: URL, opened: "site" | "browser"): void {
    if (A_FILE.test(url.pathname)) return;
    const known = this.read();
    if ((opened === "browser") === this.needsBrowser(url)) return;
    delete known[url.host];
    if (opened === "browser") known[url.host] = this.now();
    const fresh = Object.entries(known)
      .filter(([, at]) => this.now() - at < REMEMBER_MS)
      .sort(([, a], [, b]) => b - a)
      .slice(0, MAX_SITES);
    try {
      atomicWriteFileSync(this.path, `${JSON.stringify(Object.fromEntries(fresh))}\n`);
    } catch {
      // The page was read. Not remembering how costs the next read a refusal.
    }
  }

  private read(): Record<string, number> {
    try {
      if (!existsSync(this.path)) return {};
      const read = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, number>;
      return typeof read === "object" && read !== null ? read : {};
    } catch {
      return {};
    }
  }
}

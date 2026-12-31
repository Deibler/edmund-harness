import type { PageReader } from "./page-reader.ts";
/**
 * DuckDuckGo, opened in this Mac's own hidden browser: a search that needs
 * no key, no plan and no other service.
 *
 * It is the results page made for browsers without JavaScript, whose
 * robots.txt lets every robot in. Google's and Bing's do not, which is why
 * they are not here although the same browser can open them. Measured
 * 2026-12-30: a plain request is refused, and headless Chrome is shown a
 * challenge at DuckDuckGo and refused at Google, at 850 MB a search. This
 * reader is let through in 2.7 s. When it is shown a challenge as well, that
 * is the answer: nothing here solves one.
 */
import { safariReader } from "./safari-reader.ts";
import {
  type SearchAnswer,
  SearchError,
  type SearchHit,
  type SearchPeriod,
  plain,
} from "./search.ts";

const PERIOD: Record<SearchPeriod, string> = { day: "d", week: "w", month: "m", year: "y" };

export async function searchDuckDuckGo(
  opts: { query: string; count: number; since?: SearchPeriod },
  reader: Pick<PageReader, "read"> = safariReader(),
): Promise<SearchAnswer> {
  const params = new URLSearchParams({ q: opts.query });
  if (opts.since) params.set("df", PERIOD[opts.since]);
  let html: string;
  try {
    const page = await reader.read(`https://html.duckduckgo.com/html/?${params}`);
    if (!page) throw new SearchError("busy", "this Mac's browser is busy or not available");
    html = page.html ?? "";
  } catch (err) {
    if (err instanceof SearchError) throw err;
    throw new SearchError("failed", (err as Error).message);
  }
  const hits = resultsIn(html);
  if (hits.length === 0 && !/class="[^"]*\bno-results\b/.test(html)) {
    // An empty list would read as "nothing is written about this".
    throw new SearchError(
      "failed",
      /anomaly-modal|bots use DuckDuckGo/i.test(html)
        ? "it asked for proof that a person is searching"
        : "its page had no results on it that could be read",
    );
  }
  return { hits: hits.slice(0, opts.count), allowance: null };
}

function resultsIn(html: string): SearchHit[] {
  return html
    .split(/<div class="(?=result )/)
    .slice(1)
    .flatMap((block) => {
      if (/^[^"]*\bresult--ad\b/.test(block)) return [];
      const link = /<a [^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
      const url = link && target(plain(link[1]!));
      if (!url) return [];
      const about = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(block)?.[1];
      const description = about ? words(about).slice(0, 300) : "";
      return [{ title: words(link[2]!) || url, url, ...(description ? { description } : {}) }];
    });
}

const words = (html: string) => plain(html.replace(/<[^>]+>/g, ""));

/** The page a link goes to: some go by way of DuckDuckGo, with the page in `uddg`. */
function target(href: string): string | null {
  try {
    const url = new URL(href, "https://duckduckgo.com");
    const page = /(^|\.)duckduckgo\.com$/.test(url.hostname)
      ? new URL(url.searchParams.get("uddg") ?? "")
      : url;
    return /^https?:$/.test(page.protocol) ? page.href : null;
  } catch {
    return null;
  }
}

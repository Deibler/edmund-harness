/**
 * Brave Search: web pages, news, images and videos, and the text of pages
 * out of Brave's own index (`searchPages`), which visits no site and so
 * meets no wall.
 *
 * What it has to get right is refusals, because two very different ones look
 * alike. "Too many this second" passes in a second. "The allowance is spent"
 * lasts until the month turns. The tool used to retry both once and then
 * print the status: on 2026-12-23 at 23:13 UTC the key reached its monthly
 * limit, all 58 searches after that failed as "402 Payment Required", and
 * nobody was told for a day and a half. Brave names the reason in
 * `error.code`, so that is what is read here, never the status alone.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import { carriesSecret } from "../util/browse-log.ts";
import type { PageReader } from "./page-reader.ts";

const BASE = "https://api.search.brave.com/res/v1";
const REQUEST_TIMEOUT_MS = 10_000;
/** How long a search may wait for its turn at the per-second limit. */
const PATIENCE_MS = 12_000;
const MAX_REFUSALS = 15;

export const SEARCH_KINDS = ["web", "news", "images", "videos"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" } as const;
export const SEARCH_PERIODS = ["day", "week", "month", "year"] as const;
export type SearchPeriod = (typeof SEARCH_PERIODS)[number];

export type SearchHit = {
  title: string;
  url: string;
  description?: string;
  /** The day the page says it is from (YYYY-MM-DD). */
  date?: string;
  /** More of the page's own text. Only on plans that include it. */
  excerpts?: string[];
  /** For an image: the picture itself, where `url` is the page it is on. */
  image?: string;
  /** What else is worth a line: a video's length and maker, a picture's size. */
  about?: string;
};

export type SearchAnswer = {
  hits: SearchHit[];
  /** Set when the engine corrected the spelling and searched for this instead. */
  searchedFor?: string;
  /** What the engine's own model wrote about the results. */
  summary?: string;
  allowance: SearchAllowance | null;
};

/** The month's allowance, as the last answer gave it. */
export type SearchAllowance = {
  /** Requests a month. 0 when the plan counts none. */
  limit: number;
  remaining: number;
  resetsAtMs: number | null;
};

/**
 * Why there was no answer:
 * - `spent`: the allowance is used up, and every search fails until it resets
 *   or someone raises it.
 * - `key`: Brave does not accept the key, or the key may not make this call.
 * - `busy`: still over the per-second limit after waiting.
 * - `failed`: anything else.
 */
export type SearchFailure = "spent" | "key" | "busy" | "failed";

export class SearchError extends Error {
  constructor(
    readonly why: SearchFailure,
    message: string,
    readonly allowance: SearchAllowance | null = null,
  ) {
    super(message);
  }
}

/**
 * The part of Brave's month kept for what only Brave can search: news,
 * images, videos, a period. On 2026-12-27 one job's helpers used what was
 * left of the month in an afternoon, and those went with it.
 */
export const BRAVE_KEPT_PERCENT = 15;

const SPENT = new Set(["QUOTA_LIMITED", "USAGE_LIMIT_EXCEEDED", "CREDIT_EXHAUSTED"]);

type Row = {
  title?: string;
  url?: string;
  description?: string;
  page_age?: string;
  extra_snippets?: string[];
  properties?: { url?: string; width?: number; height?: number };
  video?: { duration?: string; creator?: string };
};
type Body = {
  grounding?: { generic?: { url?: string; title?: string; snippets?: string[] }[] };
  query?: { altered?: string };
  web?: { results?: Row[] };
  results?: Row[];
  error?: { code?: string; detail?: string };
};

/** The seams a test needs: the network and the clock. */
export type SearchDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
};
const REAL: SearchDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: Date.now,
  random: Math.random,
};

/** Brave's headers carry a value for each window: the second, then the month. */
function windows(headers: Headers, name: string): number[] {
  return (headers.get(name) ?? "").split(",").map((v) => Number.parseInt(v, 10));
}

function allowanceIn(headers: Headers, now: number): SearchAllowance | null {
  const limit = windows(headers, "x-ratelimit-limit")[1];
  const remaining = windows(headers, "x-ratelimit-remaining")[1];
  if (limit === undefined || remaining === undefined) return null;
  if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return null;
  const reset = windows(headers, "x-ratelimit-reset")[1];
  return {
    limit,
    remaining,
    resetsAtMs: reset !== undefined && Number.isFinite(reset) ? now + reset * 1000 : null,
  };
}

/**
 * Spaces the searches of one process. The rate is the one Brave states with
 * every answer, not a number kept here: plans differ (1 a second on the free
 * one, 50 on the paid) and a key can move between them. Until an answer has
 * said, one a second.
 *
 * Each conversation has a tool server of its own, so two processes can still
 * meet in the same second. That is what the retry in `searchBrave` is for.
 */
export class Pace {
  private perSecond = 1;
  private lastAt = Number.NEGATIVE_INFINITY;
  private queue: Promise<void> = Promise.resolve();

  turn(deps: SearchDeps): Promise<void> {
    const mine = this.queue.then(async () => {
      for (;;) {
        // Read again after each short sleep: the first answer may have said
        // the plan allows far more than one a second.
        const wait = this.lastAt + 1000 / this.perSecond - deps.now();
        if (wait <= 0) break;
        await deps.sleep(Math.min(wait, 100));
      }
      this.lastAt = deps.now();
    });
    this.queue = mine.catch(() => {});
    return mine;
  }

  learn(headers: Headers): void {
    const limit = windows(headers, "x-ratelimit-limit")[0];
    if (limit !== undefined && Number.isFinite(limit) && limit > 0) this.perSecond = limit;
  }
}
const searchPace = new Pace();
/** The index's text has a limit of its own, far above the free search one. */
const pagesPace = new Pace();

export async function searchBrave(
  opts: {
    apiKey: string;
    query: string;
    kind?: SearchKind;
    count: number;
    since?: SearchPeriod;
  },
  deps: SearchDeps = REAL,
  turns: Pace = searchPace,
): Promise<SearchAnswer> {
  const kind = opts.kind ?? "web";
  const params = new URLSearchParams({ q: opts.query, count: String(opts.count) });
  if (kind !== "images") {
    // Marks around the matched words are for a results page, not for reading.
    if (kind === "web") params.set("text_decorations", "false");
    if (kind !== "videos") params.set("extra_snippets", "true");
    if (opts.since) params.set("freshness", FRESHNESS[opts.since]);
  }
  const { body, allowance } = await ask(`/${kind}/search`, params, opts.apiKey, deps, turns);
  const rows = (kind === "web" ? body.web?.results : body.results) ?? [];
  return {
    hits: rows.flatMap((row) => hitFrom(row, kind) ?? []),
    ...(body.query?.altered ? { searchedFor: body.query.altered } : {}),
    allowance,
  };
}

/** A page as Brave's index holds it: the passages it kept, not always all of it. */
export type IndexedPage = { url: string; title: string; text: string };

/**
 * Search, and get back the text of the pages instead of links to them. It
 * comes out of Brave's index, so no site is asked and none can refuse. Paid
 * by the call from the account's credit, apart from the monthly allowance
 * the ordinary searches count against.
 */
export async function searchPages(
  opts: {
    apiKey: string;
    query: string;
    count: number;
    since?: SearchPeriod;
    /** Tokens of text to bring back in all, and from any one page. */
    tokens: number;
    tokensEach: number;
    /** Keep passages that match the words poorly. For finding one known page. */
    anyMatch?: boolean;
  },
  deps: SearchDeps = REAL,
  turns: Pace = pagesPace,
): Promise<IndexedPage[]> {
  const params = new URLSearchParams({
    q: opts.query,
    count: String(opts.count),
    maximum_number_of_urls: String(opts.count),
    maximum_number_of_tokens: String(opts.tokens),
    maximum_number_of_tokens_per_url: String(opts.tokensEach),
  });
  if (opts.anyMatch) params.set("context_threshold_mode", "disabled");
  if (opts.since) params.set("freshness", FRESHNESS[opts.since]);
  const { body } = await ask("/llm/context", params, opts.apiKey, deps, turns);
  return (body.grounding?.generic ?? []).flatMap((page) =>
    page.url && page.snippets?.length
      ? [
          {
            url: page.url,
            title: plain(page.title ?? page.url),
            text: page.snippets.join("\n\n").trim(),
          },
        ]
      : [],
  );
}

/** One request, with the waits and the reasons above. */
async function ask(
  path: string,
  params: URLSearchParams,
  apiKey: string,
  deps: SearchDeps,
  turns: Pace,
): Promise<{ body: Body; allowance: SearchAllowance | null }> {
  const url = `${BASE}${path}?${params}`;
  const init = () => ({
    headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const started = deps.now();
  let faults = 0;
  for (let refusals = 0; ; ) {
    await turns.turn(deps);
    let response: Response;
    let body: Body;
    try {
      response = await deps.fetch(url, init());
      body = (await response.json().catch(() => ({}))) as Body;
    } catch (err) {
      if (faults++ === 0) continue;
      throw new SearchError("failed", err instanceof Error ? err.message : String(err));
    }
    turns.learn(response.headers);
    const allowance = allowanceIn(response.headers, deps.now());
    if (response.ok) return { body, allowance };

    const code = body.error?.code ?? "";
    const said = body.error?.detail ?? `HTTP ${response.status}`;
    if (SPENT.has(code) || (response.status === 402 && !code)) {
      throw new SearchError("spent", said, allowance);
    }
    if (response.status === 429) {
      if (refusals >= MAX_REFUSALS || deps.now() - started > PATIENCE_MS)
        throw new SearchError("busy", said, allowance);
      // Others refused in the same second would all come back together, so
      // each waits its own while, over a span that widens with each refusal.
      refusals++;
      await deps.sleep(500 + deps.random() * 700 * refusals);
      continue;
    }
    // A key that may not make this one call still makes the others: that is
    // a failed search, not a dead key.
    const deadKey = [401, 403].includes(response.status) || /TOKEN|API_KEY/.test(code);
    if (deadKey && code !== "API_KEY_NOT_GRANTED") {
      throw new SearchError("key", said, allowance);
    }
    if (response.status >= 500 && faults++ === 0) {
      await deps.sleep(1_000);
      continue;
    }
    throw new SearchError("failed", said, allowance);
  }
}

function hitFrom(row: Row, kind: SearchKind): SearchHit | null {
  if (!row.url) return null;
  const about =
    kind === "images"
      ? row.properties?.width && row.properties.height
        ? `${row.properties.width}x${row.properties.height}`
        : ""
      : [row.video?.creator, row.video?.duration].filter(Boolean).join(", ");
  return {
    title: plain(row.title ?? row.url),
    url: row.url,
    ...(row.description ? { description: plain(row.description) } : {}),
    ...(row.page_age && /^\d{4}-\d{2}-\d{2}/.test(row.page_age)
      ? { date: row.page_age.slice(0, 10) }
      : {}),
    ...(row.extra_snippets?.length ? { excerpts: row.extra_snippets.map(plain) } : {}),
    ...(kind === "images" && row.properties?.url ? { image: row.properties.url } : {}),
    ...(about ? { about } : {}),
  };
}

export function plain(text: string): string {
  return text
    .replace(/<\/?(?:strong|b|em|i)>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** Two addresses of one page: the scheme, "www." and a last slash aside. The query counts. */
function samePage(a: string, b: string): boolean {
  const key = (raw: string) => {
    const u = new URL(raw);
    const query = [...u.searchParams]
      .filter(([name]) => !/^(utm_|fbclid$|gclid$)/.test(name))
      .map(([name, value]) => `${name}=${value}`)
      .sort();
    const path = u.pathname.replace(/\/$/, "").toLowerCase();
    return `${u.host.replace(/^www\./, "")}${path}?${query.join("&")}`;
  };
  try {
    return key(a) === key(b);
  } catch {
    return false;
  }
}

/**
 * Brave's index as a reader for `webFetch`, asked when every other way has
 * failed. It gives the page asked for or nothing: another page of the same
 * site, or the same address with another query, is not the page.
 *
 * Last because it costs a paid call and what it holds can be part of a page.
 */
export function indexReader(apiKey: string, deps: SearchDeps = REAL): PageReader {
  return {
    name: "index",
    timeoutMs: 12_000,
    lastResort: true,
    read: async (url) => {
      if (carriesSecret(url) || url.length > 400) return null;
      // One paid call. A second one, for the words in the address, found 2
      // more of 21 pages (2026-12-25) and doubled the price of every miss.
      const pages = await searchPages(
        { apiKey, query: url, count: 10, tokens: 8192, tokensEach: 8192, anyMatch: true },
        deps,
      );
      const found = pages.find((page) => samePage(page.url, url));
      if (found) return { markdown: `# ${found.title}\n\n${found.text}` };
      return null;
    },
  };
}

// ─── what the last search said about the account ────────────────────────────

/** The state of the search account, for the daemon to read (`src/alerts/search-allowance.ts`). */
export type SearchStanding = {
  atMs: number;
  /** null while searches are answered. */
  trouble: Extract<SearchFailure, "spent" | "key"> | null;
  said?: string;
  allowance: SearchAllowance | null;
};

function searchStandingPath(dataDir: string): string {
  return join(dataDir, "state", "search-standing.json");
}

/**
 * Searches run in each conversation's tool server, and alerts are sent by
 * the daemon. This file is how the one tells the other. Never throws: a
 * search that worked is not failed over its bookkeeping.
 */
export function writeSearchStanding(dataDir: string, standing: SearchStanding): void {
  try {
    atomicWriteFileSync(searchStandingPath(dataDir), `${JSON.stringify(standing)}\n`);
  } catch {
    // The next search writes it again.
  }
}

export function readSearchStanding(dataDir: string): SearchStanding | null {
  try {
    const path = searchStandingPath(dataDir);
    if (!existsSync(path)) return null;
    const read = JSON.parse(readFileSync(path, "utf8")) as SearchStanding;
    return typeof read.atMs === "number" ? read : null;
  } catch {
    return null;
  }
}

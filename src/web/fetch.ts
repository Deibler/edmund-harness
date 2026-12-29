import { spawn } from "node:child_process";
import { carriesSecret } from "../util/browse-log.ts";
import { safariReader } from "./safari-reader.ts";
import type { SiteRoutes } from "./site-routes.ts";
import { SsrfBlockedError, assertPublicUrl } from "./ssrf.ts";

const DEFAULT_MAX_CHARS = 40_000;
const DEFAULT_MAX_BYTES = 2_000_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

/**
 * fetch() with the SSRF guard applied to EVERY hop, not just the first URL.
 * `redirect: "follow"` validates the address the model asked for and then
 * happily follows a 302 to 127.0.0.1 or the metadata service. This follows
 * redirects by hand, re-checking each Location, refusing non-http schemes,
 * and dropping credential headers when the origin changes.
 */
export async function guardedFetch(
  input: URL | string,
  init: Omit<RequestInit, "redirect"> & { headers?: Record<string, string> } = {},
  opts: { maxRedirects?: number } = {},
): Promise<Response> {
  const max = opts.maxRedirects ?? MAX_REDIRECTS;
  let current = typeof input === "string" ? new URL(input) : input;
  let headers: Record<string, string> = { ...(init.headers ?? {}) };
  for (let hop = 0; ; hop++) {
    if (current.protocol !== "http:" && current.protocol !== "https:") {
      throw new Error(`Unsupported URL scheme: ${current.protocol}`);
    }
    await assertPublicUrl(current);
    const res = await fetch(current.toString(), { ...init, headers, redirect: "manual" });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (!location) return res;
    if (hop >= max) throw new Error(`Too many redirects (more than ${max})`);
    const next = new URL(location, current);
    if (next.origin !== current.origin) {
      const stripped: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) {
        if (!/^(authorization|cookie|proxy-authorization)$/i.test(k)) stripped[k] = v;
      }
      headers = stripped;
    }
    current = next;
  }
}

/**
 * What a plain request says it is: a program that reads pages. It used to
 * claim to be Chrome 122, and that claim was itself what many walls turned
 * away, since nothing else about the request is Chrome's. Measured
 * 2026-12-25 on 130 pages that had refused it in the ten days before: the
 * old name opened 8, the newest Chrome's name 27, this one 41. On 70 pages
 * that had always opened: 64, 64 and 63. It also has no version to go stale.
 */
const READER_USER_AGENT = "Mozilla/5.0 (compatible; PageReader/1.0)";

export type FetchResult = {
  url: string;
  title: string | null;
  content: string;
  truncated: boolean;
  /**
   * Who answered: "site" for the site itself, otherwise the name of the
   * reader that got the page after the site turned a plain request away.
   */
  via: string;
  /** For a stored copy, the day it was taken (YYYY-MM-DD). The page may have changed since. */
  capturedAt?: string;
  /** What each earlier attempt met, in the order tried. Empty when the site answered. */
  tried: string[];
};

/** What a reader hands back: the page as HTML, as Markdown, or as the bytes of a PDF. */
export type ReadPage = {
  html?: string;
  markdown?: string;
  pdf?: Uint8Array;
  /**
   * With `html`, from a reader that rendered the page: the text a person
   * would see. Used when the HTML converts to much less than that, as it
   * does for a page built out of components the converter cannot see into.
   */
  text?: string;
  /** Set by a reader that serves a stored copy. */
  capturedAt?: string;
};

/**
 * A way to read a page other than asking the site plainly: the browser on
 * this Mac, or text somebody has stored. No reader solves a challenge or
 * hides what it is beyond a browser's own name: a site that refuses all of
 * them is reported as unreadable.
 *
 * There were two more until 2026-12-25. Cloudflare's renderer opened a page
 * about half the times it was asked (615 of 1,176); of 26 it had opened, the
 * site itself now gave 11 to an honest request and the browser 13 of the
 * rest. Headless Chrome had rescued one page in three weeks.
 */
export type PageReader = {
  /** Short name for the result and the log: "safari", "archive", "index". */
  name: string;
  /** How long this reader may take before the next one is tried. */
  timeoutMs: number;
  /** Opens the live page in a browser. A site known to need one is opened here first. */
  browser?: boolean;
  /** Asked after all the others, and not at all when one of them has an older copy to give. */
  lastResort?: boolean;
  /** The page, or null when this reader has nothing. May throw. */
  read(url: string): Promise<ReadPage | null>;
};

/**
 * The site did not give the page to a plain request: a bot wall, a login
 * wall, a status that turns clients away, a timeout. The readers are tried
 * next. When they all fail too, the message lists what each one met, and
 * the tool tells the model plainly that it has NOT seen the page: in 90
 * days, 19 requests hit a blocked site, and at least one answer ($449
 * headlights "plug right in") was built from the listing title instead.
 */
class UnreadablePageError extends Error {}

/** A page that is gone is not a wall: no reader is asked for it. */
const GONE_STATUSES = new Set([404, 410]);

/** A page whose title says it is a wall rather than the content. */
const BLOCK_TITLE =
  /\b(blocked|access denied|just a moment|attention required|are you a robot|captcha|security check|unusual traffic|error page|pardon our interruption|request rejected|prove your humanity|verify(ing)? (that )?you are (a )?human|human verification)\b/i;

/**
 * What a wall says in its body. Only looked for on a short page: a long
 * article may quote any of these.
 */
const BLOCK_TEXT =
  /\b(enable javascript and cookies|verify(ing)? (that )?you are (a )?human|access to this page has been denied|prove your humanity|experiencing an access issue|unusual (traffic|activity) from your|automated (access|requests|queries)|complete the (security check|captcha)|press (and|&) hold)\b/i;

/** A short page whose title asks for a sign-in was sent in place of the page that was asked for. */
const SIGN_IN_TITLE = /^\s*(sign in|sign-in|signin|log in|login)\b/i;

export function looksBlocked(title: string | null, text: string): boolean {
  if (title && BLOCK_TITLE.test(title)) return true;
  if (text.length >= 2_000) return false;
  return BLOCK_TEXT.test(text) || (title !== null && SIGN_IN_TITLE.test(title));
}

/**
 * The Wayback Machine as a reader: the newest stored copy of the page, as
 * the site served it. It is the one reader whose answer can be old, so the
 * copy's date travels with the result and the tool says it to the model.
 *
 * An address that carries what looks like a credential is never asked
 * about: the question itself would hand the address to a third party.
 */
export function archiveReader(): PageReader {
  return {
    name: "archive",
    timeoutMs: 15_000,
    read: async (url) => {
      if (carriesSecret(url)) return null;
      const lookup = await guardedFetch(
        `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`,
        { headers: { Accept: "application/json" } },
      );
      if (!lookup.ok) throw new Error(`HTTP ${lookup.status} from the archive`);
      const found = (await lookup.json()) as {
        archived_snapshots?: {
          closest?: { available?: boolean; timestamp?: string; status?: string };
        };
      };
      const snap = found.archived_snapshots?.closest;
      const stamp = snap?.timestamp;
      if (!snap?.available || snap.status !== "200" || !stamp || !/^\d{8}/.test(stamp)) return null;
      // `id_` asks for the bytes the site sent, without the archive's own page furniture.
      const copy = await guardedFetch(`https://web.archive.org/web/${stamp}id_/${url}`, {
        headers: { "User-Agent": READER_USER_AGENT },
      });
      if (!copy.ok) throw new Error(`HTTP ${copy.status} for the stored copy`);
      const capturedAt = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
      const type = copy.headers.get("content-type") ?? "";
      if (type.includes("pdf")) {
        return { pdf: new Uint8Array(await copy.arrayBuffer()), capturedAt };
      }
      return { html: await copy.text(), capturedAt };
    },
  };
}

/** Text of a PDF, by `pdftotext` (poppler). Throws when it is not installed. */
export async function pdfToText(bytes: Uint8Array): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const proc = spawn("pdftotext", ["-layout", "-", "-"], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("the PDF took too long to read"));
    }, 30_000);
    proc.stdout.on("data", (c) => {
      if (out.length < DEFAULT_MAX_BYTES * 2) out += c.toString();
    });
    proc.on("error", () => {
      clearTimeout(timer);
      reject(new Error("it is a PDF, and pdftotext is not installed to read it"));
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolve(normalizeWhitespace(out.replace(/\f/g, "\n\n")));
      else reject(new Error("it is a PDF with no text in it (a scan, or protected)"));
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end(bytes);
  });
}

/** Text under this many characters from an HTML page reads as an app shell, not the page. */
const THIN_PAGE_CHARS = 300;
/** A stored copy older than this is held back while the readers after it are tried. */
const FRESH_COPY_DAYS = 30;
const MAX_PDF_BYTES = 20_000_000;

type Page = { title: string | null; content: string };

async function pageFrom(read: ReadPage, mode: "markdown" | "text"): Promise<Page> {
  if (read.pdf) return { title: null, content: await pdfToText(read.pdf) };
  if (read.markdown !== undefined) {
    // A renderer's Markdown may open with front matter that carries the title.
    const front = read.markdown.match(/^---\n([\s\S]*?)\n---\n?/);
    const title =
      front?.[1]?.match(/^title:\s*"?(.*?)"?\s*$/m)?.[1] ??
      read.markdown.match(/^#\s+(.+)$/m)?.[1] ??
      null;
    const body = front ? read.markdown.slice(front[0].length) : read.markdown;
    return { title: title?.trim() || null, content: normalizeWhitespace(body) };
  }
  const html = read.html ?? "";
  const content = mode === "text" ? htmlToText(html) : htmlToMarkdown(html);
  const seen = read.text ? normalizeWhitespace(read.text) : "";
  return {
    title: extractTitle(html),
    content: content.trim().length * SEEN_TEXT_RATIO < seen.length ? seen : content,
  };
}

/** A rendered page's visible text replaces its converted HTML when it is this many times longer. */
const SEEN_TEXT_RATIO = 3;

function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function ageInDays(day: string): number {
  return (Date.now() - Date.parse(`${day}T00:00:00Z`)) / 86_400_000;
}

/**
 * The page straight from the site. Throws `UnreadablePageError` when the
 * site turned the request away (the readers are worth trying) and a plain
 * `Error` when no reader would help: the page is gone, or is not text.
 */
async function fromSite(
  url: URL,
  mode: "markdown" | "text",
  timeoutMs: number,
  maxBytes: number,
): Promise<Page & { url: string; cut: boolean; html: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await guardedFetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": READER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
  } catch (err) {
    if (err instanceof SsrfBlockedError) throw err;
    if (controller.signal.aborted) {
      throw new UnreadablePageError(`Fetch timed out after ${timeoutMs}ms`);
    }
    if (err instanceof Error && /^(Unsupported URL scheme|Too many redirects)/.test(err.message)) {
      throw err;
    }
    throw new UnreadablePageError(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const status = `HTTP ${response.status} ${response.statusText}`.trim();
    if (GONE_STATUSES.has(response.status)) throw new Error(status);
    throw new UnreadablePageError(`HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const isPdf = contentType.includes("pdf");
  const isHtml = contentType.includes("html");
  if (
    !isPdf &&
    !isHtml &&
    !contentType.includes("text") &&
    !contentType.includes("xml") &&
    !contentType.includes("json")
  ) {
    throw new Error(`Unsupported content type: ${contentType}`);
  }

  // Stream body up to the limit
  const limit = isPdf ? MAX_PDF_BYTES : maxBytes;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Response body is empty");

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let cut = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > limit) {
      chunks.push(value.slice(0, value.byteLength - (totalBytes - limit)));
      cut = true;
      reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }

  const bytes = concatUint8Arrays(chunks);
  const finalUrl = response.url || url.toString();
  if (isPdf) {
    if (cut) throw new Error(`a PDF over ${MAX_PDF_BYTES / 1_000_000} MB`);
    return { url: finalUrl, title: null, content: await pdfToText(bytes), cut: false, html: false };
  }
  const body = new TextDecoder().decode(bytes);
  if (!isHtml && !contentType.includes("xml")) {
    return { url: finalUrl, title: null, content: body.trim(), cut, html: false };
  }
  const title = extractTitle(body);
  const content = mode === "text" ? htmlToText(body) : htmlToMarkdown(body);
  if (looksBlocked(title, content)) {
    throw new UnreadablePageError(`a block page ("${title ?? "untitled"}")`);
  }
  return { url: finalUrl, title, content, cut, html: isHtml };
}

export async function webFetch(
  urlStr: string,
  opts: {
    maxChars?: number;
    mode?: "markdown" | "text";
    timeoutMs?: number;
    maxBytes?: number;
    /**
     * Ask the readers when the site turns the request away. Default on.
     * Off for anything on the reply path: a reader can take 20 s.
     */
    browserFallback?: boolean;
    /** Readers that need the deployment's credentials, asked after the usual ones. */
    readers?: PageReader[];
    /** Which sites need the browser, so a read can start with it. */
    routes?: SiteRoutes;
    /** The whole list of readers, in place of the usual one. For tests. */
    ladder?: PageReader[];
  } = {},
): Promise<FetchResult> {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const mode = opts.mode ?? "markdown";

  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error(`Invalid URL: ${urlStr}`);
  }

  const done = (
    page: Page,
    rest: Pick<FetchResult, "url" | "via" | "tried" | "capturedAt"> & { cut?: boolean },
  ): FetchResult => {
    const truncated = rest.cut === true || page.content.length > maxChars;
    return {
      url: rest.url,
      title: page.title,
      content: truncated ? page.content.slice(0, maxChars) : page.content,
      truncated,
      via: rest.via,
      tried: rest.tried,
      ...(rest.capturedAt ? { capturedAt: rest.capturedAt } : {}),
    };
  };

  const tried: string[] = [];
  // What the site gave when it gave too little to be the page: kept, and
  // returned if no reader does better.
  let thin: FetchResult | null = null;

  /** The page from one reader, or null with what it met added to `tried`. */
  const from = async (reader: PageReader): Promise<FetchResult | null> => {
    let page: Page;
    let capturedAt: string | undefined;
    try {
      const read = await within(reader.read(urlStr), reader.timeoutMs);
      if (!read) {
        tried.push(`${reader.name}: nothing`);
        return null;
      }
      page = await pageFrom(read, mode);
      capturedAt = read.capturedAt;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      tried.push(`${reader.name}: ${why.replace(/\s+/g, " ").slice(0, 80)}`);
      return null;
    }
    const length = page.content.trim().length;
    if (looksBlocked(page.title, page.content)) {
      tried.push(`${reader.name}: refused too ("${page.title ?? "untitled"}")`);
      return null;
    }
    const floor = thin
      ? Math.max(THIN_PAGE_CHARS, thin.content.trim().length * 2)
      : THIN_PAGE_CHARS;
    if (length < floor) {
      tried.push(`${reader.name}: only ${length} characters`);
      return null;
    }
    if (reader.browser) opts.routes?.learn(url, "browser");
    return done(page, { url: urlStr, via: reader.name, tried: [...tried], capturedAt });
  };

  const readers =
    opts.browserFallback === false
      ? []
      : (opts.ladder ?? [safariReader(), archiveReader(), ...(opts.readers ?? [])]);
  // A site that turned plain requests away the last time is opened in the
  // browser at once. If that fails, everything else is still tried.
  const first = opts.routes?.needsBrowser(url) ? readers.find((r) => r.browser) : undefined;
  if (first) {
    // The site step below checks the address; this goes ahead of it.
    await assertPublicUrl(url);
    const page = await from(first);
    if (page) return page;
  }

  try {
    const page = await fromSite(
      url,
      mode,
      opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      opts.maxBytes ?? DEFAULT_MAX_BYTES,
    );
    const whole = done(page, { url: page.url, via: "site", tried, cut: page.cut });
    const isThin = page.html && page.content.trim().length < THIN_PAGE_CHARS;
    if (!isThin || opts.browserFallback === false) {
      if (!isThin) opts.routes?.learn(url, "site");
      return whole;
    }
    thin = whole;
    tried.push(`the site gave only ${page.content.trim().length} characters`);
  } catch (err) {
    if (!(err instanceof UnreadablePageError)) throw err;
    if (opts.browserFallback === false) throw err;
    tried.push(`the site: ${err.message}`);
  }

  // A stored copy too old to prefer over a live answer that may still come.
  let old: FetchResult | null = null;
  const rest = readers.filter((reader) => reader !== first);
  for (const [i, reader] of rest.entries()) {
    if (reader.lastResort && old) continue;
    const page = await from(reader);
    if (!page) continue;
    const more = i < rest.length - 1;
    if (page.capturedAt && more && ageInDays(page.capturedAt) > FRESH_COPY_DAYS) {
      old ??= page;
      tried.push(`${reader.name}: only a copy from ${page.capturedAt}`);
      continue;
    }
    return page;
  }
  if (old) return old;
  if (thin) return { ...thin, tried };
  throw new UnreadablePageError(tried.join("; "));
}

/**
 * The lines above a page's text: its title and address, and, for a stored
 * copy, the day it was taken. The date is said here, in the result, because
 * it has to be in front of the model when it is about to quote a price or a
 * schedule from a page that may have changed since.
 */
export function pageHeader(result: FetchResult): string {
  const top = result.title ? `# ${result.title}\n${result.url}` : result.url;
  const stored = result.capturedAt
    ? `\n[A stored copy from ${result.capturedAt} (Wayback Machine): the site would not answer today. Right for an article or a recipe. Prices, stock, hours, schedules and standings may have changed since: give the date with anything you take from it.]`
    : "";
  const indexed =
    result.via === "index"
      ? "\n[The site would not answer, so this is the text a search engine's index holds for this page. It can be missing parts and be older than today, with no date to say how old. Do not take a missing detail as absent from the page, and say so with any price, stock, hours or schedule you take from it.]"
      : "";
  return `${top}${stored}${indexed}\n\n`;
}

function concatUint8Arrays(arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((n, a) => n + a.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

function extractTitle(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m || !m[1]) return null;
  return decodeEntities(m[1]).replace(/\s+/g, " ").trim() || null;
}

function htmlToMarkdown(html: string): string {
  let text = html;

  // Remove invisible/non-content blocks
  text = text
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gis, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gis, "")
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gis, "")
    .replace(/<nav\b[^<]*(?:(?!<\/nav>)<[^<]*)*<\/nav>/gis, "")
    .replace(/<footer\b[^<]*(?:(?!<\/footer>)<[^<]*)*<\/footer>/gis, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  // Headings
  for (let i = 1; i <= 6; i++) {
    const hashes = "#".repeat(i);
    text = text.replace(
      new RegExp(`<h${i}[^>]*>([\\s\\S]*?)<\\/h${i}>`, "gi"),
      (_, inner) => `\n\n${hashes} ${stripTags(inner).trim()}\n\n`,
    );
  }

  // Links
  text = text.replace(/<a\s[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const linkText = stripTags(inner).trim();
    if (!linkText) return href;
    if (!href || href === "#" || href.startsWith("javascript:")) return linkText;
    return `[${linkText}](${href})`;
  });

  // Bold / italic
  text = text.replace(
    /<(?:strong|b)[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi,
    (_, c) => `**${stripTags(c).trim()}**`,
  );
  text = text.replace(
    /<(?:em|i)[^>]*>([\s\S]*?)<\/(?:em|i)>/gi,
    (_, c) => `*${stripTags(c).trim()}*`,
  );

  // Code
  text = text.replace(
    /<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi,
    (_, c) => `\n\`\`\`\n${decodeEntities(stripTags(c))}\n\`\`\`\n`,
  );
  text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, c) => `\`${stripTags(c)}\``);

  // Lists
  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, c) => `\n- ${stripTags(c).trim()}`);

  // Block elements → newlines
  text = text.replace(
    /<(?:p|div|section|article|main|header|blockquote|tr|br\s*\/?)( [^>]*)?\/?>/gi,
    "\n",
  );
  text = text.replace(
    /<\/(?:p|div|section|article|main|blockquote|ul|ol|table|thead|tbody|tr)>/gi,
    "\n",
  );

  text = stripTags(text);
  text = decodeEntities(text);
  return normalizeWhitespace(text);
}

function htmlToText(html: string): string {
  let text = html;
  text = text
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gis, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gis, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n");
  text = stripTags(text);
  text = decodeEntities(text);
  return normalizeWhitespace(text);
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, "");
}

function decodeEntities(html: string): string {
  return html
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(Number.parseInt(d, 10)));
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\t/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .replace(/[ ]\n/g, "\n")
    .replace(/\n[ ]/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export { SsrfBlockedError };

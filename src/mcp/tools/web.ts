import { z } from "zod";
import { dispatchOrRun } from "../../background/dispatch.ts";
import { SsrfBlockedError, pageHeader } from "../../web/fetch.ts";
import { readPage } from "../../web/read-page.ts";
import {
  type IndexedPage,
  SEARCH_KINDS,
  SEARCH_PERIODS,
  type SearchAnswer,
  SearchError,
  type SearchHit,
  type SearchKind,
  searchBrave,
  searchPages,
  writeSearchStanding,
} from "../../web/search.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const MAX_SEARCH_RESULTS = 20;
const DEFAULT_SEARCH_RESULTS = 5;

const SearchInput = z.object({
  query: z.string().describe("Search query."),
  count: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_RESULTS)
    .optional()
    .describe(
      `Number of results to return (default ${DEFAULT_SEARCH_RESULTS}, max ${MAX_SEARCH_RESULTS}). One search costs the same whatever the count, so ask for more here before searching again.`,
    ),
  kind: z
    .enum([...SEARCH_KINDS, "pages"])
    .optional()
    .describe(
      'What to search: "web" (default), "news" (articles, newest coverage, with their dates), "images" (the picture\'s own address and the page it is on), "videos", or "pages": the text of the best pages themselves instead of links, out of the search engine\'s index. No site is visited, so none can turn you away: right for a question whose answer is on a shop, news or listing page. Paid by the call: not for an ordinary search.',
    ),
  since: z
    .enum(SEARCH_PERIODS)
    .optional()
    .describe("Only pages from the last day, week, month or year. Not for images."),
});

const FetchInput = z.object({
  url: z.string().describe("HTTP or HTTPS URL to fetch."),
  mode: z
    .enum(["markdown", "text"])
    .optional()
    .describe(
      'Extraction mode: "markdown" (default) preserves headers/links/code; "text" returns plain prose.',
    ),
  max_chars: z
    .number()
    .int()
    .min(500)
    .max(100_000)
    .optional()
    .describe("Maximum characters to return (default 40,000)."),
  async: z
    .boolean()
    .optional()
    .describe(
      "Run in background. Most pages fetch in 1-5s so inline is usually fine, but pass true for pages that might be slow (JS-heavy sites, rate-limited APIs).",
    ),
});

export function webTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "web_search",
      skill: "lookup",
      description:
        "Search the web, the news, images or videos: the one tool for it. Returns titles, URLs, dates and short descriptions. A description is a pointer, not the page: read the result with web_fetch before stating what it says.",
      inputSchema: SearchInput,
      handler: async (args) => {
        const apiKey = ctx.config.keys.brave;
        if (!apiKey) {
          return {
            content: [
              {
                type: "text",
                text: "web_search is not configured: no Brave API key in config.keys.brave",
              },
            ],
            isError: true,
          };
        }

        const { data_dir } = ctx.config.paths;
        const count = args.count ?? DEFAULT_SEARCH_RESULTS;
        const links = async (kind: SearchKind) => {
          const answer = await searchBrave({
            apiKey,
            query: args.query,
            kind,
            count,
            since: args.since,
          });
          writeSearchStanding(data_dir, {
            atMs: Date.now(),
            trouble: null,
            allowance: answer.allowance,
          });
          return searchText(args.query, kind, answer);
        };
        const pages = async () =>
          pagesText(
            args.query,
            await searchPages({
              apiKey,
              query: args.query,
              count,
              since: args.since,
              tokens: PAGES_TOKENS,
              tokensEach: PAGES_TOKENS_EACH,
            }),
          );
        // Pages are paid by the call and links are not, so links stand in when
        // the credit is spent. Not the other way: the built-in search the
        // model is sent to instead costs the account nothing.
        const kind = args.kind ?? "web";
        const ways = kind === "pages" ? [pages, () => links("web")] : [() => links(kind)];
        let failure = new SearchError("failed", "nothing was asked");
        for (const [i, way] of ways.entries()) {
          try {
            return { content: [{ type: "text", text: await way() }] };
          } catch (err) {
            const met =
              err instanceof SearchError ? err : new SearchError("failed", (err as Error).message);
            // The first refusal is the one about what was asked for.
            if (i === 0) failure = met;
            if (met.why !== "spent") break;
          }
        }
        if (failure.why === "spent" || failure.why === "key") {
          writeSearchStanding(data_dir, {
            atMs: Date.now(),
            trouble: failure.why,
            said: failure.message,
            allowance: failure.allowance,
          });
        }
        return { content: [{ type: "text", text: searchFailedText(failure) }], isError: true };
      },
    },
    {
      name: "web_fetch",
      skill: "lookup",
      description:
        "Read a web page: the one tool for it. Returns the page as Markdown or text, with navigation and scripts stripped; a PDF comes back as its text. A page the site will not give to a plain request (a bot wall, 'verify you are human', a page that needs JavaScript) is opened in a browser on this Mac, with no logins, and failing that comes from a stored copy; what each site needs is remembered. So there is nothing to retry with another tool, and a result that starts COULD NOT READ means the page cannot be had. A stored copy says its date at the top. Pass async:true only when chaining several slow fetches.",
      inputSchema: FetchInput,
      handler: async (args) => {
        if (args.async === true) {
          return dispatchOrRun("web_fetch", args as Record<string, unknown>, ctx);
        }
        try {
          const result = await readPage(ctx.config, args.url, {
            mode: args.mode ?? "markdown",
            maxChars: args.max_chars,
          });

          const header = pageHeader(result);
          const truncatedNote = result.truncated
            ? "\n\n[Content truncated — use max_chars to increase limit]"
            : "";
          const thinNote =
            result.content.trim().length < 300
              ? `\n\n[Only ${result.content.trim().length} characters of text came back. This may be an app shell or a wall, not the page: do not state details it does not show.]`
              : "";

          return {
            content: [
              {
                type: "text",
                text: `${header}${result.content}${truncatedNote}${thinNote}`,
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (err instanceof SsrfBlockedError) {
            return { content: [{ type: "text", text: `Blocked: ${msg}` }], isError: true };
          }
          return {
            content: [{ type: "text", text: unreadablePageText(args.url, msg) }],
            isError: true,
          };
        }
      },
    },
  ];
}

/** Text brought back by a "pages" search, in all and from one page. About a long article's worth. */
const PAGES_TOKENS = 6_000;
const PAGES_TOKENS_EACH = 2_000;

function pagesText(query: string, pages: IndexedPage[]): string {
  if (pages.length === 0) return `No results for: ${query}`;
  const note =
    "[Text from a search engine's index, not from the sites today. It can be missing parts of a page, and be older than today: check a price, stock, hours or a schedule with web_fetch on the address before stating it as current.]";
  return `Pages for "${query}":\n${note}\n\n${pages
    .map((page, i) => `## ${i + 1}. ${page.title}\n${page.url}\n\n${page.text}`)
    .join("\n\n")}`;
}

/** How many results carry the page's own text, where the plan returns it. */
const HITS_WITH_EXCERPTS = 5;
const EXCERPTS_EACH = 2;
const EXCERPT_CHARS = 300;

export function searchText(query: string, kind: SearchKind, answer: SearchAnswer): string {
  const instead = answer.searchedFor ? ` (searched for "${answer.searchedFor}")` : "";
  if (answer.hits.length === 0) return `No results for: ${query}${instead}`;
  const lines = answer.hits.map((hit, i) => hitText(hit, i));
  const what = kind === "web" ? "Search" : { news: "News", images: "Image", videos: "Video" }[kind];
  return `${what} results for "${query}"${instead}:\n\n${lines.join("\n\n")}`;
}

function hitText(hit: SearchHit, i: number): string {
  const facts = [hit.date, hit.about].filter(Boolean).join(", ");
  const excerpts = i < HITS_WITH_EXCERPTS ? (hit.excerpts ?? []).slice(0, EXCERPTS_EACH) : [];
  return [
    `${i + 1}. ${hit.title}${facts ? ` (${facts})` : ""}`,
    hit.url,
    ...(hit.image ? [`image: ${hit.image}`] : []),
    ...(hit.description ? [hit.description] : []),
    ...excerpts.map((e) => `from the page: "${e.slice(0, EXCERPT_CHARS)}"`),
  ].join("\n   ");
}

/**
 * What the model is told when a search was not answered. "Try again" and
 * "it is out until January" call for opposite things, and the status alone
 * said neither: in the outage of 2026-12-23 the tool was called 33 more
 * times over two days for the same answer.
 */
export function searchFailedText(failure: SearchError): string {
  const builtIn =
    "Use your built-in web search for this instead (`WebSearch`, loaded with ToolSearch): it runs on another service. Read what it finds with web_fetch as usual.";
  const resets = failure.allowance?.resetsAtMs;
  const until = resets
    ? ` until ${new Date(resets).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}`
    : "";
  switch (failure.why) {
    case "spent":
      return `WEB SEARCH IS OUT${until}: its allowance for the month is used up. The words you searched for are not the reason, so do not call web_search again this turn. ${builtIn} The operator is told automatically.`;
    case "key":
      return `WEB SEARCH IS OUT: the search service does not accept its key (${failure.message}). Do not call web_search again this turn. ${builtIn} The operator is told automatically.`;
    case "busy":
      return `Not searched: too many searches at once, and this one waited its limit. Search again, with fewer side by side.`;
    case "failed":
      return `Not searched: ${failure.message}. Try once more; if it fails again: ${builtIn}`;
  }
}

/**
 * What the model is told when a page could not be read. The rule against
 * guessing lives in the tool result rather than only in the system prompt,
 * because it has to be in front of the model at the moment it is about to
 * fill the gap from a search snippet or the title.
 */
export function unreadablePageText(url: string, reason: string): string {
  return [
    `COULD NOT READ ${url} (${reason}).`,
    "You have not seen this page. Do not state its contents, prices, specs, fit, stock or availability as fact, and do not fill them in from a title or search snippet.",
    'The other ways to read it were tried as well, so do not ask another fetch tool for the same address. What to do next, in order, is in `read_skill("lookup")`: the same fact on another site, a source that answers programs directly, an older copy, the `chrome-devtools` browser for a page that needs a login. If none gets it, tell the person you couldn\'t open it and ask for a screenshot or the details.',
  ].join("\n");
}

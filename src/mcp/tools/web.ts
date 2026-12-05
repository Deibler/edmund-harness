import { z } from "zod";
import { dispatchOrRun } from "../../background/dispatch.ts";
import { pageReaders } from "../../background/page-readers.ts";
import { log } from "../../util/log.ts";
import { SsrfBlockedError, pageHeader, webFetch } from "../../web/fetch.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const MAX_SEARCH_RESULTS = 10;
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
      `Number of results to return (default ${DEFAULT_SEARCH_RESULTS}, max ${MAX_SEARCH_RESULTS}).`,
    ),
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

type BraveResult = {
  title: string;
  url: string;
  description?: string;
};

type BraveResponse = {
  web?: {
    results?: BraveResult[];
  };
};

export function webTools(ctx: ToolContext): ToolDef[] {
  return [
    {
      name: "web_search",
      skill: "lookup",
      description:
        "Search the web: the one tool for it. Returns titles, URLs and short descriptions. A description is a pointer, not the page: read the result with web_fetch before stating what it says.",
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

        const count = args.count ?? DEFAULT_SEARCH_RESULTS;
        const params = new URLSearchParams({ q: args.query, count: String(count) });
        const ask = () =>
          fetch(`https://api.search.brave.com/res/v1/web/search?${params}`, {
            headers: {
              Accept: "application/json",
              "Accept-Encoding": "gzip",
              "X-Subscription-Token": apiKey,
            },
          });
        // One more try for an answer that says "not now": a rate limit or a
        // fault on their side. Anything else would fail the same way again.
        let response = await ask();
        if (response.status === 429 || response.status >= 500) {
          await new Promise((r) => setTimeout(r, 1_200));
          response = await ask();
        }

        if (!response.ok) {
          return {
            content: [
              {
                type: "text",
                text: `Brave Search API error: ${response.status} ${response.statusText}`,
              },
            ],
            isError: true,
          };
        }

        const data = (await response.json()) as BraveResponse;
        const results = data.web?.results ?? [];

        if (results.length === 0) {
          return { content: [{ type: "text", text: `No results for: ${args.query}` }] };
        }

        const lines = results.map((r, i) => {
          const desc = r.description ? `\n   ${r.description}` : "";
          return `${i + 1}. ${r.title}\n   ${r.url}${desc}`;
        });

        return {
          content: [
            {
              type: "text",
              text: `Search results for "${args.query}":\n\n${lines.join("\n\n")}`,
            },
          ],
        };
      },
    },
    {
      name: "web_fetch",
      skill: "lookup",
      description:
        "Read a web page: the one tool for it. Returns the page as Markdown or text, with navigation and scripts stripped; a PDF comes back as its text. When the site turns a plain request away (a bot wall, 'verify you are human', a page that needs JavaScript) it tries the other ways itself, in order: a rendering service, Safari's engine on this Mac (a real browser, with no logins), the newest stored copy in the Wayback Machine. So there is nothing to retry with another tool, and a result that starts COULD NOT READ means every way was tried. A stored copy says its date at the top. Pass async:true only when chaining several slow fetches.",
      inputSchema: FetchInput,
      handler: async (args) => {
        if (args.async === true) {
          return dispatchOrRun("web_fetch", args as Record<string, unknown>, ctx);
        }
        try {
          const result = await webFetch(args.url, {
            mode: args.mode ?? "markdown",
            maxChars: args.max_chars,
            readers: pageReaders(ctx.config),
          });
          // Which way each page came is the number that says whether the
          // readers are earning their place: count `via` by day.
          if (result.via !== "site") {
            log.info("tool", "web_fetch read another way", {
              via: result.via,
              host: hostOf(args.url),
              ...(result.capturedAt ? { copy_from: result.capturedAt } : {}),
              tried: result.tried.join("; ").slice(0, 300),
            });
          }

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

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "?";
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

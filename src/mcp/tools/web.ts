import { z } from "zod";
import { dispatchOrRun } from "../../background/dispatch.ts";
import {
  ENGINE_NAMES,
  ENGINE_NOTES,
  type SearchEngine,
  braveIsPaidFor,
  engineOrder,
  keepsToPeriod,
  searchEngines,
  searchWithModel,
} from "../../model/web-search.ts";
import { isSubagentSession } from "../../sessions/key.ts";
import { log } from "../../util/log.ts";
import { searchDuckDuckGo } from "../../web/duckduckgo.ts";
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
  readSearchStanding,
  searchBrave,
  searchPages,
  writeSearchStanding,
} from "../../web/search.ts";
import type { ToolContext } from "../context.ts";
import type { ToolDef } from "./types.ts";

const MAX_SEARCH_RESULTS = 20;
const DEFAULT_SEARCH_RESULTS = 5;

const searchInput = (engines: readonly SearchEngine[]) => {
  // With none set up the search answers with what is missing.
  const names = engines.length > 0 ? engines : (["brave"] as const);
  return z.object({
    engine: z
      .enum(names as readonly [SearchEngine, ...SearchEngine[]])
      .optional()
      .describe(
        `Which search engine to ask. They search differently, so one often has what another missed: when a search comes back thin, ask another before rewording twice, and for something that matters ask two side by side. ${names.map((e) => `"${e}": ${ENGINE_NOTES[e]}`).join(". ")}. Leave it out for the one that suits this conversation; the result says which answered.`,
      ),
    query: z.string().describe("Search query."),
    count: z
      .number()
      .int()
      .min(1)
      .max(MAX_SEARCH_RESULTS)
      .optional()
      .describe(
        `Number of results to return (default ${DEFAULT_SEARCH_RESULTS} from Brave and ${DEFAULT_SEARCH_RESULTS * 2} from the others, max ${MAX_SEARCH_RESULTS}). One search costs the same whatever the count, so ask for more here before searching again.`,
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
};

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
        "Search the web, the news, images or videos: the one tool for it, with a choice of `engine`. Returns titles, URLs and short descriptions, with dates where the engine has them. A description is a pointer, not the page: read the result with web_fetch before stating what it says.",
      inputSchema: searchInput(searchEngines(ctx.config)),
      handler: async (args) => {
        const kind = args.kind ?? "web";
        const attempts = searchAttempts(ctx, args);
        if (attempts.length === 0) {
          const text =
            kind === "web"
              ? "web_search is not configured: it needs a Brave API key in config.keys.brave, or an engine under [web_search]"
              : `A "${kind}" search needs a Brave API key in config.keys.brave, and there is none. Search without \`kind\` instead.`;
          return { content: [{ type: "text", text }], isError: true };
        }

        const failures: { engine: SearchEngine; error: SearchError }[] = [];
        for (const { engine, run } of attempts) {
          const started = Date.now();
          try {
            const text = await run();
            log.info("tool", "web_search answered", {
              engine,
              picked: args.engine ?? "none",
              kind,
              after: failures.map((f) => f.engine).join(",") || "none",
              ms: Date.now() - started,
            });
            const notes = searchNotes(args, engine, failures);
            return { content: [{ type: "text", text: [...notes, text].join("\n") }] };
          } catch (err) {
            const error =
              err instanceof SearchError ? err : new SearchError("failed", (err as Error).message);
            failures.push({ engine, error });
            if (engine !== "brave") failedAt.set(engine, Date.now());
            log.warn("tool", "web_search engine gave nothing", {
              engine,
              why: error.why,
              err: error.message.slice(0, 200),
            });
          }
        }
        return { content: [{ type: "text", text: allFailedText(failures) }], isError: true };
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

/** When an engine run by a CLI last failed in this process, so the next search does not wait on it first. */
const failedAt = new Map<SearchEngine, number>();
const REST_MS = 5 * 60_000;

type SearchArgs = z.infer<ReturnType<typeof searchInput>>;
type Attempt = { engine: SearchEngine; run: () => Promise<string> };

/** Every way this search can be answered, in the order to try them. */
function searchAttempts(ctx: ToolContext, args: SearchArgs): Attempt[] {
  const { config } = ctx;
  const { data_dir } = config.paths;
  const apiKey = config.keys.brave;
  const kind = args.kind ?? "web";
  const now = Date.now();

  const links = (what: SearchKind) => async () => {
    try {
      const answer = await searchBrave({
        apiKey,
        query: args.query,
        kind: what,
        count: args.count ?? DEFAULT_SEARCH_RESULTS,
        since: args.since,
      });
      writeSearchStanding(data_dir, { atMs: now, trouble: null, allowance: answer.allowance });
      return searchText(args.query, what, answer, "brave");
    } catch (err) {
      if (err instanceof SearchError && (err.why === "spent" || err.why === "key")) {
        writeSearchStanding(data_dir, {
          atMs: now,
          trouble: err.why,
          said: err.message,
          allowance: err.allowance,
        });
      }
      throw err;
    }
  };
  const pages = async () =>
    pagesText(
      args.query,
      await searchPages({
        apiKey,
        query: args.query,
        count: args.count ?? DEFAULT_SEARCH_RESULTS,
        since: args.since,
        tokens: PAGES_TOKENS,
        tokensEach: PAGES_TOKENS_EACH,
      }),
    );
  // The others give a title, an address and a line, so more of them cost little to read.
  const count = args.count ?? DEFAULT_SEARCH_RESULTS * 2;
  const web = (engine: SearchEngine): Attempt => ({
    engine,
    run:
      engine === "brave"
        ? links("web")
        : async () =>
            searchText(
              args.query,
              "web",
              await (engine === "duckduckgo"
                ? searchDuckDuckGo({ query: args.query, count, since: args.since })
                : searchWithModel({
                    engine,
                    config,
                    query: args.query,
                    count,
                    sessionKey: ctx.sessionKey,
                  })),
              engine,
            ),
  });

  const here = searchEngines(config);
  const order = engineOrder({
    here,
    picked: args.engine,
    period: args.since !== undefined,
    helper: isSubagentSession(ctx.sessionKey),
    braveIsPaidFor: braveIsPaidFor(readSearchStanding(data_dir), now),
    resting: new Set(here.filter((e) => now - (failedAt.get(e) ?? 0) < REST_MS)),
  });
  if (kind === "web") return order.map(web);
  if (!apiKey) return [];
  const own: Attempt = { engine: "brave", run: kind === "pages" ? pages : links(kind) };
  // No web result stands in for a picture or a video.
  if (kind === "images" || kind === "videos") return [own];
  // Pages are paid by the call and links are not, so links stand in when the credit is spent.
  const others = order.filter((e) => e !== "brave").map(web);
  return kind === "pages" ? [own, web("brave"), ...others] : [own, ...others];
}

/** What the model has to know about the list that the list does not say. */
function searchNotes(
  args: SearchArgs,
  engine: SearchEngine,
  failures: { engine: SearchEngine; error: SearchError }[],
): string[] {
  const kind = args.kind ?? "web";
  const notes: string[] = [];
  const failed = failures[0];
  if (failed) {
    const instead = kind === "web" ? "" : `, so these are ordinary web results, not "${kind}"`;
    notes.push(
      `[${ENGINE_NAMES[failed.engine]} gave no answer (${failureWords(failed.error)})${instead}.]`,
    );
  }
  if (kind !== "web" && args.engine && args.engine !== "brave" && engine === "brave") {
    notes.push(
      `[Only Brave searches "${kind}", so it was asked and not ${ENGINE_NAMES[args.engine]}.]`,
    );
  }
  if (args.since && !keepsToPeriod(engine)) {
    notes.push(
      `[${ENGINE_NAMES[engine]} cannot keep to the last ${args.since}: check the date on each page.]`,
    );
  }
  return notes;
}

/** Text brought back by a "pages" search, in all and from one page. About a long article's worth. */
const PAGES_TOKENS = 6_000;
const PAGES_TOKENS_EACH = 2_000;

function pagesText(query: string, pages: IndexedPage[]): string {
  if (pages.length === 0) return `No results for: ${query}`;
  const note =
    "[Text from a search engine's index, not from the sites today. It can be missing parts of a page, and be older than today: check a price, stock, hours or a schedule with web_fetch on the address before stating it as current.]";
  return `Pages for "${query}", from Brave:\n${note}\n\n${pages
    .map((page, i) => `## ${i + 1}. ${page.title}\n${page.url}\n\n${page.text}`)
    .join("\n\n")}`;
}

/** How many results carry the page's own text, where the plan returns it. */
const HITS_WITH_EXCERPTS = 5;
const EXCERPTS_EACH = 2;
const EXCERPT_CHARS = 300;

export function searchText(
  query: string,
  kind: SearchKind,
  answer: SearchAnswer,
  engine: SearchEngine,
): string {
  const instead = answer.searchedFor ? ` (searched for "${answer.searchedFor}")` : "";
  const from = ENGINE_NAMES[engine];
  if (answer.hits.length === 0) return `No results from ${from} for: ${query}${instead}`;
  const lines = answer.hits.map((hit, i) => hitText(hit, i));
  const what = kind === "web" ? "Search" : { news: "News", images: "Image", videos: "Video" }[kind];
  const summary = answer.summary
    ? `\n\nThe search's own summary, which can be wrong; the pages are the source:\n${answer.summary}`
    : "";
  return `${what} results for "${query}"${instead}, from ${from}:\n\n${lines.join("\n\n")}${summary}`;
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

function resetDay(failure: SearchError): string {
  const resets = failure.allowance?.resetsAtMs;
  return resets
    ? ` until ${new Date(resets).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" })}`
    : "";
}

function failureWords(failure: SearchError): string {
  if (failure.why === "spent") return `its allowance is used up${resetDay(failure)}`;
  if (failure.why === "key") return "it does not accept its key";
  return failure.why === "busy" ? "too many searches at once" : failure.message.slice(0, 160);
}

/** Every engine was asked and none answered. */
function allFailedText(failures: { engine: SearchEngine; error: SearchError }[]): string {
  const engines = new Set(failures.map((f) => f.engine));
  if (engines.size === 1 && engines.has("brave")) return searchFailedText(failures[0]!.error);
  const each = failures.map((f) => `${ENGINE_NAMES[f.engine]}: ${failureWords(f.error)}`);
  return `Not searched: no engine answered (${each.join("; ")}). The words you searched for are not the reason. Try once more; if it fails again, go to a likely site directly with web_fetch, or say you could not search.`;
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
  const until = resetDay(failure);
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

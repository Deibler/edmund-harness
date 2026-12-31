/**
 * `web_search` tells "too many this second" from "the allowance is spent".
 * The first is waited out. The second is said plainly, goes to another engine
 * (`search-engines.test.ts`) or to the model's built-in search where Brave is
 * the only one, and reaches the operator: on 2026-12-23 it did none
 * of those, and search was out for a day and a half with nobody told.
 * The network and the clock are stand-ins.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchAlert, watchSearchAllowance } from "../src/alerts/search-allowance.ts";
import type { ToolContext } from "../src/mcp/context.ts";
import { searchFailedText, searchText, webTools } from "../src/mcp/tools/web.ts";
import { pageHeader, webFetch } from "../src/web/fetch.ts";
import type { PageReader } from "../src/web/page-reader.ts";
import {
  Pace,
  SearchError,
  type SearchStanding,
  indexReader,
  readSearchStanding,
  searchBrave,
  writeSearchStanding,
} from "../src/web/search.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const dir = mkdtempSync(join(tmpdir(), "web-search-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const MONTH = 2_678_400;
const headers = (perSecond: number, limit: number, remaining: number) => ({
  "content-type": "application/json",
  "x-ratelimit-limit": `${perSecond}, ${limit}`,
  "x-ratelimit-policy": `${perSecond};w=1, ${limit};w=${MONTH}`,
  "x-ratelimit-remaining": `0, ${remaining}`,
  "x-ratelimit-reset": "1, 86400",
});
const page = (n = 1, rate = 1) =>
  new Response(
    JSON.stringify({
      web: {
        results: Array.from({ length: n }, (_, i) => ({
          title: `T${i}`,
          url: `https://e.example/${i}`,
        })),
      },
    }),
    { headers: headers(rate, 2000, 1500) },
  );
const refusal = (status: number, code: string, detail = "no", limit = 2000) =>
  new Response(JSON.stringify({ error: { code, detail } }), {
    status,
    headers: headers(1, limit, 0),
  });

/** A clock that moves only when something sleeps, and a scripted service. */
function world(answers: (url: URL, call: number, now: number) => Response | Error) {
  let now = 1_000_000;
  const asked: { url: URL; at: number }[] = [];
  return {
    asked,
    now: () => now,
    deps: {
      now: () => now,
      random: () => 0.5,
      sleep: async (ms: number) => {
        now += ms;
      },
      fetch: async (url: string) => {
        asked.push({ url: new URL(url), at: now });
        const answer = answers(new URL(url), asked.length, now);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}
const ask = (w: ReturnType<typeof world>, more = {}, pace = new Pace()) =>
  searchBrave({ apiKey: "k", query: "q", count: 5, ...more }, w.deps, pace);

describe("asking", () => {
  test("each kind goes to its own address, with the period in Brave's words", async () => {
    const w = world(() => page());
    await ask(w, { since: "week" });
    await ask(w, { kind: "news", since: "day" });
    await ask(w, { kind: "images", since: "day" });
    await ask(w, { kind: "videos" });
    expect(w.asked.map((a) => a.url.pathname)).toEqual([
      "/res/v1/web/search",
      "/res/v1/news/search",
      "/res/v1/images/search",
      "/res/v1/videos/search",
    ]);
    expect(w.asked.map((a) => a.url.searchParams.get("freshness"))).toEqual([
      "pw",
      "pd",
      null,
      null,
    ]);
  });

  test("what comes back is clean text with its date", async () => {
    const w = world(
      () =>
        new Response(
          JSON.stringify({
            query: { altered: "apple crisp" },
            web: {
              results: [
                {
                  title: "Crisp &amp; crumble",
                  url: "https://e.example/a",
                  description: "The <strong>best</strong> one&#x27;s here",
                  page_age: "2026-12-22T17:47:54",
                  extra_snippets: ["Bake at 350."],
                },
                { title: "no address" },
              ],
            },
          }),
          { headers: headers(1, 2000, 1999) },
        ),
    );
    const answer = await ask(w);
    expect(answer.allowance).toMatchObject({ limit: 2000, remaining: 1999 });
    const text = searchText("aple crisp", "web", answer, "brave");
    expect(text).toBe(
      [
        'Search results for "aple crisp" (searched for "apple crisp"), from Brave:',
        "",
        "1. Crisp & crumble (2026-12-22)",
        "   https://e.example/a",
        "   The best one's here",
        '   from the page: "Bake at 350."',
      ].join("\n"),
    );
  });

  test("an image result gives the picture's own address", async () => {
    const w = world(
      () =>
        new Response(
          JSON.stringify({
            results: [
              {
                title: "Ship",
                url: "https://e.example/page",
                properties: { url: "https://e.example/ship.jpg", width: 780, height: 520 },
              },
            ],
          }),
        ),
    );
    const text = searchText("ship", "images", await ask(w, { kind: "images" }), "brave");
    expect(text).toContain(
      "1. Ship (780x520)\n   https://e.example/page\n   image: https://e.example/ship.jpg",
    );
  });
});

describe("the limit per second", () => {
  test("searches side by side are spaced at the rate the plan states", async () => {
    const w = world(() => page());
    const pace = new Pace();
    await Promise.all([1, 2, 3, 4].map(() => ask(w, {}, pace)));
    const gaps = w.asked.slice(1).map((a, i) => a.at - w.asked[i]!.at);
    expect(gaps.every((g) => g >= 1000)).toBe(true);
  });

  test("a plan that allows fifty is not held to one", async () => {
    const w = world(() => page(1, 50));
    const pace = new Pace();
    await ask(w, {}, pace);
    const before = w.now();
    await Promise.all([1, 2, 3, 4].map(() => ask(w, {}, pace)));
    expect(w.now() - before).toBeLessThan(500);
  });

  test("a refusal for this second is waited out, however many times it comes", async () => {
    const w = world((_u, call) => (call < 5 ? refusal(429, "RATE_LIMITED") : page()));
    expect((await ask(w)).hits).toHaveLength(1);
    expect(w.asked).toHaveLength(5);
  });

  test("and given up on in the end", async () => {
    const w = world(() => refusal(429, "RATE_LIMITED"));
    const err = await ask(w).catch((e) => e);
    expect(err).toBeInstanceOf(SearchError);
    expect(err.why).toBe("busy");
    expect(w.asked.length).toBeLessThanOrEqual(16);
  });
});

describe("the allowance is spent", () => {
  for (const [status, code] of [
    [429, "QUOTA_LIMITED"],
    [402, "USAGE_LIMIT_EXCEEDED"],
    [402, "CREDIT_EXHAUSTED"],
  ] as const) {
    test(`${status} ${code} is asked once and said as what it is`, async () => {
      const w = world(() => refusal(status, code));
      const err = await ask(w).catch((e) => e);
      expect(err.why).toBe("spent");
      expect(w.asked).toHaveLength(1);
      const text = searchFailedText(err);
      expect(text).toStartWith("WEB SEARCH IS OUT until ");
      expect(text).toContain("`WebSearch`");
      expect(text).toContain("do not call web_search again this turn");
    });
  }

  test("a key Brave refuses is not a spent one, and one call it may not make is neither", async () => {
    const dead = await ask(world(() => refusal(422, "SUBSCRIPTION_TOKEN_INVALID"))).catch((e) => e);
    expect(dead.why).toBe("key");
    const one = await ask(world(() => refusal(403, "API_KEY_NOT_GRANTED"))).catch((e) => e);
    expect(one.why).toBe("failed");
  });

  test("a fault on the way gets one more try", async () => {
    const w = world((_u, call) => (call === 1 ? new Error("socket closed") : page()));
    expect((await ask(w)).hits).toHaveLength(1);
    const down = world(() => new Response("", { status: 503 }));
    expect((await ask(down).catch((e) => e)).why).toBe("failed");
    expect(down.asked).toHaveLength(2);
  });
});

describe("the operator is told", () => {
  const NOW = Date.parse("2026-12-20T12:00:00Z");
  const JAN = Date.parse("2027-01-01T00:00:00Z");
  const stand = (s: Partial<SearchStanding>) =>
    writeSearchStanding(dir, {
      atMs: NOW - 60_000,
      trouble: null,
      allowance: { limit: 2000, remaining: 1500, resetsAtMs: JAN },
      ...s,
    });

  test("nothing while there is plenty, or no monthly count", () => {
    stand({});
    expect(searchAlert(dir, NOW)).toBeNull();
    stand({ allowance: { limit: 0, remaining: 0, resetsAtMs: JAN } });
    expect(searchAlert(dir, NOW)).toBeNull();
  });

  test("at four fifths, once: the text that tells alerts apart does not move with the count", () => {
    stand({ allowance: { limit: 2000, remaining: 390, resetsAtMs: JAN } });
    const first = searchAlert(dir, NOW)!.text;
    stand({ allowance: { limit: 2000, remaining: 12, resetsAtMs: JAN + 900 } });
    const later = searchAlert(dir, NOW)!.text;
    expect(first).toContain("390 of 2000");
    // OperatorAlert dedupes on the first 120 characters.
    expect(later.slice(0, 80)).toBe(first.slice(0, 80));
    expect(first.slice(0, 120)).not.toContain("390");
  });

  test("when it is out, and not from an old standing", async () => {
    stand({ trouble: "spent", said: "Usage limit exceeded." });
    const sent: string[] = [];
    const alert = {
      notify: async (p: { error: string }) => {
        sent.push(p.error);
        return true;
      },
    };
    expect(await watchSearchAllowance(dir, alert, NOW)).toBe(true);
    expect(sent[0]).toContain("Web search is out");
    expect(sent[0]).toContain("Jan 1");
    expect(await watchSearchAllowance(dir, alert, NOW + 3 * 86_400_000)).toBe(false);
    expect(readSearchStanding(dir)?.trouble).toBe("spent");
  });
});

const PASSAGE = "The shop opens at nine on weekdays and at ten on Saturday. ".repeat(8);
const indexed = (...urls: string[]) =>
  new Response(
    JSON.stringify({
      grounding: { generic: urls.map((url) => ({ url, title: "Hours", snippets: [PASSAGE] })) },
    }),
    { headers: headers(50, 0, 0) },
  );

describe("the index as a reader", () => {
  const read = (w: ReturnType<typeof world>, url: string) => indexReader("k", w.deps).read(url);

  test("gives the page asked for, in one paid call", async () => {
    const first = world(() =>
      indexed("https://e.example/other", "https://www.e.example/shop/hours/"),
    );
    expect((await read(first, "https://e.example/shop/hours?utm_source=x"))?.markdown).toContain(
      "opens at nine",
    );
    expect(first.asked).toHaveLength(1);
  });

  test("never another page of the site, nor the same address with another query", async () => {
    const w = world(() => indexed("https://e.example/shop", "https://e.example/room?id=7"));
    expect(await read(w, "https://e.example/shop/hours")).toBeNull();
    expect(await read(w, "https://e.example/room?id=8")).toBeNull();
    expect(await read(w, "https://e.example/room")).toBeNull();
    expect(await read(w, "https://e.example/room?id=7")).not.toBeNull();
  });

  test("an address with a credential in it is not sent", async () => {
    const w = world(() => indexed());
    expect(await read(w, "https://e.example/f?access_token=abcdef0123456789abcdef")).toBeNull();
    expect(w.asked).toHaveLength(0);
  });

  test("asked last, said for what it is, and not at all when there is an older copy", async () => {
    globalThis.fetch = (async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
    let asked = 0;
    const index: PageReader = {
      name: "index",
      timeoutMs: 1_000,
      lastResort: true,
      read: async () => {
        asked++;
        return { markdown: PASSAGE };
      },
    };
    const stands = (page: { markdown: string; capturedAt: string } | null): PageReader => ({
      name: "archive",
      timeoutMs: 1_000,
      read: async () => page,
    });
    const got = await webFetch("https://example.com/a", { ladder: [stands(null), index] });
    expect(got.via).toBe("index");
    expect(pageHeader(got)).toContain("a search engine's index holds");
    const old = { markdown: PASSAGE, capturedAt: "2025-01-02" };
    const copy = await webFetch("https://example.com/a", { ladder: [stands(old), index] });
    expect(copy.via).toBe("archive");
    expect(asked).toBe(1);
  });
});

describe("the tool, when one way of asking is spent", () => {
  const tool = () => {
    const ctx = {
      config: { keys: { brave: "k" }, paths: { data_dir: dir } },
      sessionKey: "imessage:dm:+15550100007",
    };
    return webTools(ctx as unknown as ToolContext).find((t) => t.name === "web_search")!;
  };
  const run = async (args: Record<string, unknown>, service: (path: string) => Response) => {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(new URL(url).pathname);
      return service(new URL(url).pathname);
    }) as unknown as typeof fetch;
    const out = await tool().handler(args as never);
    return {
      asked,
      text: (out.content[0] as { text: string }).text,
      isError: out.isError === true,
    };
  };
  const isPages = (path: string) => path.endsWith("/llm/context");

  test("a pages search brings text back, marked as the index's", async () => {
    const got = await run({ query: "q", kind: "pages" }, () => indexed("https://e.example/a"));
    expect(got.asked).toEqual(["/res/v1/llm/context"]);
    expect(got.text).toContain("not from the sites today");
    expect(got.text).toContain("opens at nine");
  });

  test("links spent: no paid call is made in their place, and it is written down", async () => {
    const got = await run({ query: "q" }, (p) =>
      isPages(p) ? indexed("https://e.example/a") : refusal(429, "QUOTA_LIMITED"),
    );
    expect(got.isError).toBe(true);
    expect(got.asked).toEqual(["/res/v1/web/search"]);
    expect(got.text).toContain("`WebSearch`");
    expect(readSearchStanding(dir)?.trouble).toBe("spent");
  });

  test("credit spent: a pages search still gives links", async () => {
    const got = await run({ query: "q", kind: "pages" }, (p) =>
      isPages(p) ? refusal(402, "CREDIT_EXHAUSTED") : page(),
    );
    expect(got.isError).toBe(false);
    expect(got.text).toContain("https://e.example/0");
  });

  test("both spent: the model is sent to its built-in search", async () => {
    const got = await run({ query: "q", kind: "pages" }, (p) =>
      refusal(isPages(p) ? 402 : 429, isPages(p) ? "CREDIT_EXHAUSTED" : "QUOTA_LIMITED"),
    );
    expect(got.isError).toBe(true);
    expect(got.asked).toHaveLength(2);
    expect(got.text).toContain("WEB SEARCH IS OUT");
  });
});

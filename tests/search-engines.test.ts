/**
 * `web_search` offers the engines that are set up, asks the one the model
 * picked, and goes on to the next when one gives no answer, saying so.
 *
 * On 2026-12-27 one job's helpers used up a month of Brave in an afternoon,
 * so what is held here above all is who is asked when nobody picked. No real
 * CLI is reached: a stand-in `claude` answers with events in the shape CLI
 * 2.1.358 writes, and Codex's come from a real run of 0.179 (2026-12-30).
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../src/mcp/context.ts";
import { webTools } from "../src/mcp/tools/web.ts";
import { codexOneShotPlan } from "../src/model/one-shot.ts";
import {
  type SearchEngine,
  braveIsPaidFor,
  claudeQuery,
  claudeResults,
  engineOrder,
  openaiResults,
  searchEngines,
  searchWithModel,
} from "../src/model/web-search.ts";
import { getSpendLedger } from "../src/spend/ledger.ts";
import { searchDuckDuckGo } from "../src/web/duckduckgo.ts";
import { type SearchStanding, readSearchStanding, writeSearchStanding } from "../src/web/search.ts";
import { until } from "./helpers/wait.ts";

const dir = mkdtempSync(join(tmpdir(), "search-engines-"));
const bin = mkdtempSync(join(tmpdir(), "fake-claude-search-"));
const saw = join(bin, "saw.json");
const realFetch = globalThis.fetch;
const realPath = process.env.PATH;

const FOUND = {
  type: "user",
  tool_use_result: {
    query: "q",
    results: [
      { tool_use_id: "t", content: [{ title: "One", url: "https://one.example/a" }] },
      "Both pages say nine.",
      { tool_use_id: "u", content: [{ title: "Two", url: "https://two.example/b" }] },
    ],
  },
};
const DONE = { type: "result", result: "done", total_cost_usd: 0.014 };

/** A `claude` that writes down what it was asked and answers with these events. */
function standIn(events: object[], exit = 0): void {
  writeFileSync(join(bin, "events"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nexec "${process.execPath}" -e 'const fs=require("fs");fs.writeFileSync(${JSON.stringify(saw)},JSON.stringify({args:process.argv.slice(1),input:fs.readFileSync(0,"utf8")}));process.stdout.write(fs.readFileSync(${JSON.stringify(join(bin, "events"))},"utf8"));process.exitCode=${exit}' -- "$@"\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
}
const asked = () => JSON.parse(readFileSync(saw, "utf8")) as { args: string[]; input: string };

beforeEach(() => {
  process.env.PATH = `${bin}:${realPath}`;
  rmSync(saw, { force: true });
  rmSync(join(dir, "state"), { recursive: true, force: true });
  standIn([FOUND, DONE]);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env.PATH = realPath;
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

const config = (brave: string, openai = "", claude = "claude-haiku-5-5") =>
  ({
    keys: { brave },
    paths: { data_dir: dir },
    web_search: { openai_model: openai, claude_model: claude },
  }) as unknown as ToolContext["config"];

const CHAT = "imessage:dm:+15550100007";
const HELPER = "agent:agent_20261230T000000_abcdef_1";
const tool = (cfg = config("k"), sessionKey = CHAT) =>
  webTools({ config: cfg, sessionKey, dataDir: dir } as unknown as ToolContext).find(
    (t) => t.name === "web_search",
  )!;

/** Brave, answering or refusing, and what it was asked. */
function brave(answer: "links" | "spent"): string[] {
  const paths: string[] = [];
  globalThis.fetch = (async (url: string) => {
    paths.push(new URL(url).pathname);
    const rows = [{ title: "B", url: "https://b.example/" }];
    return answer === "links"
      ? new Response(JSON.stringify({ web: { results: rows }, results: rows }), {
          headers: { "x-ratelimit-limit": "50, 2000", "x-ratelimit-remaining": "49, 1500" },
        })
      : new Response(JSON.stringify({ error: { code: "QUOTA_LIMITED", detail: "no" } }), {
          status: 429,
          headers: { "x-ratelimit-limit": "1, 2000", "x-ratelimit-remaining": "0, 0" },
        });
  }) as unknown as typeof fetch;
  return paths;
}
const run = async (args: Record<string, unknown>, t = tool()) => {
  const out = await t.handler(args as never);
  return { text: (out.content[0] as { text: string }).text, isError: out.isError === true };
};

describe("who is asked when nobody picked", () => {
  const here: SearchEngine[] = ["brave", "openai", "claude", "duckduckgo"];
  const order = (o: Partial<Parameters<typeof engineOrder>[0]>) =>
    engineOrder({ here, helper: false, braveIsPaidFor: true, ...o }).join(" ");

  test("a conversation asks the fastest first, a helper leaves it for last", () => {
    expect(order({})).toBe("brave openai claude duckduckgo");
    expect(order({ helper: true })).toBe("openai claude duckduckgo brave");
  });

  test("Brave goes last when its searches are not paid for, and an engine that just failed too", () => {
    expect(order({ braveIsPaidFor: false })).toBe("openai claude duckduckgo brave");
    expect(order({ helper: true, resting: new Set(["openai"] as const) })).toBe(
      "claude duckduckgo brave openai",
    );
  });

  test("what the model picked comes before all of it, when it is set up here", () => {
    expect(order({ picked: "brave", helper: true, braveIsPaidFor: false })).toBe(
      "brave openai claude duckduckgo",
    );
    expect(order({ picked: "openai", here: ["brave", "claude"] })).toBe("brave claude");
  });

  test("for a period, the engines that can keep to one come first, the free one when Brave bills", () => {
    expect(order({ period: true })).toBe("brave duckduckgo openai claude");
    expect(order({ period: true, braveIsPaidFor: false })).toBe("duckduckgo brave openai claude");
    expect(order({ period: true, picked: "claude" })).toBe("claude brave duckduckgo openai");
  });

  const NOW = Date.parse("2026-12-20T12:00:00Z");
  const JAN = Date.parse("2027-01-01T00:00:00Z");
  const paidFor = (remaining: number, more: Partial<SearchStanding> = {}, limit = 2000) =>
    braveIsPaidFor(
      {
        atMs: NOW - 60_000,
        trouble: null,
        allowance: { limit, remaining, resetsAtMs: JAN },
        ...more,
      },
      NOW,
    );

  test("the last of the month is kept, and a new month is a new one", () => {
    expect(braveIsPaidFor(null, NOW)).toBe(true);
    expect(paidFor(301)).toBe(true);
    expect(paidFor(300)).toBe(false);
    expect(
      paidFor(0, { trouble: "spent", allowance: { limit: 2000, remaining: 0, resetsAtMs: NOW } }),
    ).toBe(true);
  });

  test("a plan with no monthly count bills each search, so none is paid for", () => {
    expect(paidFor(0, {}, 0)).toBe(false);
  });

  test("a refusal is believed for an hour, not for the month", () => {
    expect(paidFor(1500, { trouble: "spent" })).toBe(false);
    expect(paidFor(1500, { trouble: "spent", atMs: NOW - 61 * 60_000 })).toBe(true);
  });
});

describe("the engines offered", () => {
  test("are the ones set up, each under its own name", () => {
    expect(searchEngines(config("k", "gpt-6-luna"))).toEqual(["brave", "openai", "claude"]);
    expect(searchEngines(config("", ""))).toEqual(["claude"]);
    const mac = { web_search: { openai_model: "", claude_model: "", duckduckgo: true } };
    expect(searchEngines(mac as never)).toEqual(["duckduckgo"]);
    // A name from the other CLI would search the other engine.
    expect(searchEngines(config("", "claude-haiku-5-5", "gpt-6-luna"))).toEqual([]);
  });

  test("and the tool takes no other", () => {
    const schema = tool(config("k")).inputSchema;
    expect(schema.safeParse({ query: "q", engine: "claude" }).success).toBe(true);
    expect(schema.safeParse({ query: "q", engine: "openai" }).success).toBe(false);
  });
});

describe("a search run by a CLI", () => {
  test("Claude's links and summary are read out of the event", () => {
    expect(claudeResults(FOUND)).toEqual({
      hits: [
        { title: "One", url: "https://one.example/a" },
        { title: "Two", url: "https://two.example/b" },
      ],
      summary: "Both pages say nine.",
    });
    expect(claudeResults({ type: "user", tool_use_result: "denied" })).toBeNull();
  });

  test("Codex's results are, and nothing but web addresses", () => {
    const results = [
      { type: "text_result", title: "# Tolls", url: "https://toll.example/", snippet: "Up\n 4%" },
      { type: "text_result", title: "x", url: "file:///etc/hosts" },
    ];
    const item = { type: "web_search", query: "q", results };
    expect(openaiResults({ type: "item.completed", item })).toEqual({
      hits: [{ title: "Tolls", url: "https://toll.example/", description: "Up 4%" }],
    });
    expect(openaiResults({ type: "item.started", item })).toBeNull();
    expect(openaiResults({ type: "item.completed", item: { type: "agent_message" } })).toBeNull();
  });

  test("`site:` goes to Claude as a domain, which it keeps to", () => {
    expect(claudeQuery("lantern tours")).toBe("lantern tours");
    expect(claudeQuery('site:nws.example "wind chill" criteria')).toBe(
      '"wind chill" criteria\nOnly these sites: nws.example',
    );
    expect(claudeQuery("(site:a.example OR site:b.example/x) tours")).toBe(
      "tours\nOnly these sites: a.example, b.example",
    );
    expect(claudeQuery("tours -site:a.example")).toBe("tours -site:a.example");
    expect(claudeQuery("site:a.example")).toBe("site:a.example");
  });

  test("has the search and nothing else, on either CLI, and is booked", async () => {
    let args: string[] = [];
    const answer = await searchWithModel(
      {
        engine: "openai",
        config: config("", "gpt-6-luna"),
        query: "q",
        count: 1,
        sessionKey: CHAT,
      },
      async (input) => {
        args = input.args;
        const results = [1, 2].map((n) => ({ title: `${n}`, url: `https://r.example/${n}` }));
        input.onEvent!({ type: "item.completed", item: { type: "web_search", results } });
        return {
          ok: true,
          model: "gpt-6-luna",
          costUsd: null,
          planTokens: { input: 900, cachedInput: 700, output: 5 },
          durationMs: 5,
        } as never;
      },
    );
    expect(answer.hits).toHaveLength(1);
    // No shell and next to nothing readable: what comes back was written by strangers.
    expect(codexOneShotPlan(args)).toMatchObject({ guest: true, sandboxed: false, effort: "low" });
    const booked = () =>
      getSpendLedger(dir)
        [
          // biome-ignore lint/complexity/useLiteralKeys: the handle is private, and this only reads
          "db"
        ].query("SELECT session_key, model, in_tokens FROM turns WHERE subsystem = 'web-search'")
        .all();
    await until(() => booked().length > 0);
    expect(booked()).toContainEqual({ session_key: CHAT, model: "gpt-6-luna", in_tokens: 900 });
  });

  test("one that never searched is a failure, not an empty list", async () => {
    const quiet = searchWithModel(
      { engine: "claude", config: config(""), query: "q", count: 5, sessionKey: CHAT },
      async () => ({ ok: true, error: null, durationMs: 1, model: null, costUsd: null }) as never,
    );
    expect(await quiet.catch((e) => e.message)).toBe("it answered without searching");
  });
});

describe("DuckDuckGo in this Mac's browser", () => {
  const result = (href: string, kind = "web-result") =>
    `<div class="result results_links ${kind} "><h2 class="result__title"><a rel="nofollow" class="result__a" href="${href}">Tolls &amp; <b>rates</b></a></h2><a class="result__snippet" href="x">Up <b>4%</b>
      in January.</a></div>`;
  const search = async (html: string | null, more = {}) => {
    const opened: string[] = [];
    const read = async (url: string) => {
      opened.push(url);
      return html === null ? null : { html };
    };
    const answer = await searchDuckDuckGo(
      { query: "toll rates", count: 10, ...more },
      { read },
    ).catch((e: Error) => e.message);
    return { opened, answer };
  };

  test("gives each result's own address, and no advertisement", async () => {
    const through = "//duckduckgo.com/l/?uddg=https%3A%2F%2Ftwo.example%2Fb%3Fx%3D1&amp;rut=9";
    const { opened, answer } = await search(
      result("https://ad.example/", "result--ad") +
        result("https://one.example/a?x=1&amp;y=2") +
        result(through) +
        result("https://duckduckgo.com/y.js?ad_domain=z.example"),
      { since: "week" },
    );
    expect(opened).toEqual(["https://html.duckduckgo.com/html/?q=toll+rates&df=w"]);
    expect(answer).toEqual({
      hits: ["https://one.example/a?x=1&y=2", "https://two.example/b?x=1"].map((url) => ({
        title: "Tolls & rates",
        url,
        description: "Up 4% in January.",
      })),
      allowance: null,
    });
  });

  test("nothing found is an empty list; a challenge or a page that changed is not", async () => {
    expect((await search('<div class="no-results">No results.</div>')).answer).toMatchObject({
      hits: [],
    });
    const wall = '<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>';
    expect((await search(wall)).answer).toContain("asked for proof");
    expect((await search("<div>new page</div>")).answer).toContain("could be read");
    expect((await search(null)).answer).toContain("busy");
  });
});

describe("the tool", () => {
  test("asks the engine that was picked, and says which answered", async () => {
    const paths = brave("links");
    const got = await run({ query: "site:one.example hours", engine: "claude" });
    expect(paths).toEqual([]);
    expect(got.text).toStartWith('Search results for "site:one.example hours", from Claude:');
    expect(got.text).toContain("https://two.example/b");
    expect(got.text).toContain("which can be wrong");
    expect(asked().input).toBe("hours\nOnly these sites: one.example");
    expect(asked().args.join(" ")).toContain("--tools WebSearch");
  });

  test("a helper's search does not touch Brave; a conversation's does", async () => {
    const paths = brave("links");
    expect((await run({ query: "q" }, tool(config("k"), HELPER))).text).toContain("from Claude");
    expect(paths).toEqual([]);
    expect((await run({ query: "q" })).text).toContain("from Brave");
    expect(paths).toHaveLength(1);
  });

  test("a conversation's does not either on a plan that bills each search", async () => {
    const paths = brave("links");
    const allowance = { limit: 0, remaining: 0, resetsAtMs: null };
    writeSearchStanding(dir, { atMs: Date.now(), trouble: null, allowance });
    expect((await run({ query: "q" })).text).toContain("from Claude");
    expect(paths).toEqual([]);
    // Except for what only Brave can do.
    expect((await run({ query: "q", since: "week" })).text).toContain("from Brave");
    expect((await run({ query: "q", kind: "news" })).text).toContain("News results");
  });

  test("spent: another engine answers, the result says so, and it is written down", async () => {
    brave("spent");
    const got = await run({ query: "q", kind: "news", since: "week" });
    expect(got.isError).toBe(false);
    expect(got.text).toContain("[Brave gave no answer (its allowance is used up)");
    expect(got.text).toContain('not "news"');
    expect(got.text).toContain("cannot keep to the last week");
    expect(got.text).toContain("from Claude");
    expect(readSearchStanding(dir)?.trouble).toBe("spent");
  });

  test("no web result stands in for a picture", async () => {
    brave("spent");
    const got = await run({ query: "q", kind: "images", engine: "claude" });
    expect(got.isError).toBe(true);
    expect(existsSync(saw)).toBe(false);
  });

  // Last: an engine that failed is asked last for a while, in the whole process.
  test("when none answers, it says what each met", async () => {
    brave("spent");
    standIn([], 1);
    const got = await run({ query: "q" });
    expect(got.isError).toBe(true);
    expect(got.text).toContain("Brave: its allowance is used up");
    expect(got.text).toContain("Claude: claude exited 1");
  });
});

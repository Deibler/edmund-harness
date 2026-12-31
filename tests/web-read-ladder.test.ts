/**
 * `web_fetch` is the one tool that reads a page. When the site turns a plain
 * request away it asks the readers in order and takes the first that
 * returns the page and not a wall. fetch is mocked, and the readers here
 * are stand-ins: no browser is started and nothing leaves the machine but
 * the name lookups for example.com that the address guard makes.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carriesSecret } from "../src/util/browse-log.ts";
import { archiveReader, pageHeader, pdfToText, webFetch } from "../src/web/fetch.ts";
import type { PageReader, ReadPage } from "../src/web/page-reader.ts";
import { safariReader } from "../src/web/safari-reader.ts";
import { SiteRoutes } from "../src/web/site-routes.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function site(answer: (url: string) => Response): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    asked.push(String(input));
    return answer(String(input));
  }) as typeof fetch;
  return asked;
}

const html = (title: string, body: string, status = 200) =>
  new Response(`<html><head><title>${title}</title></head><body><p>${body}</p></body></html>`, {
    status,
    headers: { "content-type": "text/html" },
  });
const wall = () => html("Just a moment...", "Verify you are human", 403);
const LONG = "The recipe calls for two cups of flour and a cup of sugar. ".repeat(12);

function reader(name: string, page: ReadPage | null | Error, asked: string[] = []): PageReader {
  return {
    name,
    timeoutMs: 1_000,
    read: async (url) => {
      asked.push(`${name} ${url}`);
      if (page instanceof Error) throw page;
      return page;
    },
  };
}

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe("the site answers", () => {
  test("no reader is asked", async () => {
    site(() => html("Sugar cookies", LONG));
    const asked: string[] = [];
    const r = await webFetch("https://example.com/cookies", {
      ladder: [reader("renderer", { markdown: "# Other\n\nother" }, asked)],
    });
    expect(r.via).toBe("site");
    expect(r.title).toBe("Sugar cookies");
    expect(r.tried).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("a page that is gone is reported gone, and no reader is asked", async () => {
    site(() => html("Not found", "nothing here", 404));
    const asked: string[] = [];
    await expect(
      webFetch("https://example.com/old", { ladder: [reader("archive", { html: LONG }, asked)] }),
    ).rejects.toThrow(/HTTP 404/);
    expect(asked).toEqual([]);
  });

  test("JSON is read as text", async () => {
    site(
      () =>
        new Response('{"standings":[1,2,3]}', { headers: { "content-type": "application/json" } }),
    );
    const r = await webFetch("https://example.com/api", { ladder: [] });
    expect(r.content).toBe('{"standings":[1,2,3]}');
  });
});

describe("the site turns the request away", () => {
  test("the first reader with the page answers, and the result says who", async () => {
    site(wall);
    const r = await webFetch("https://example.com/cookies", {
      ladder: [reader("renderer", { markdown: `---\ntitle: "Sugar cookies"\n---\n${LONG}` })],
    });
    expect(r.via).toBe("renderer");
    expect(r.title).toBe("Sugar cookies");
    expect(r.content).toStartWith("The recipe calls for");
    expect(r.tried).toEqual(["the site: HTTP 403"]);
  });

  test("a wall served with a 200 counts as turned away", async () => {
    site(() => html("Access Denied", "You don't have permission"));
    const r = await webFetch("https://example.com/shop", {
      ladder: [reader("renderer", { html: `<title>Shop</title><p>${LONG}</p>` })],
    });
    expect(r.via).toBe("renderer");
    expect(r.tried[0]).toContain("a block page");
  });

  test("a reader that meets the wall too, throws, or has nothing is passed over", async () => {
    site(wall);
    const asked: string[] = [];
    const r = await webFetch("https://example.com/cookies", {
      ladder: [
        reader(
          "renderer",
          { html: "<title>Just a moment...</title><p>Verify you are human</p>" },
          asked,
        ),
        reader("second", new Error("HTTP 422 the target closed"), asked),
        reader("third", null, asked),
        reader(
          "archive",
          { html: `<title>Sugar cookies</title><p>${LONG}</p>`, capturedAt: daysAgo(3) },
          asked,
        ),
      ],
    });
    expect(asked.map((a) => a.split(" ")[0])).toEqual(["renderer", "second", "third", "archive"]);
    expect(r.via).toBe("archive");
    expect(r.capturedAt).toBe(daysAgo(3));
    expect(r.tried).toEqual([
      "the site: HTTP 403",
      'renderer: refused too ("Just a moment...")',
      "second: HTTP 422 the target closed",
      "third: nothing",
    ]);
  });

  test("a reader that never answers is given up on", async () => {
    site(wall);
    const stuck: PageReader = { name: "stuck", timeoutMs: 30, read: () => new Promise(() => {}) };
    const r = await webFetch("https://example.com/cookies", {
      ladder: [stuck, reader("renderer", { markdown: LONG })],
    });
    expect(r.via).toBe("renderer");
    expect(r.tried[1]).toStartWith("stuck: no answer in");
  });

  test("when every way fails, the error names each one", async () => {
    site(wall);
    await expect(
      webFetch("https://example.com/cookies", {
        ladder: [reader("renderer", null), reader("archive", null)],
      }),
    ).rejects.toThrow("the site: HTTP 403; renderer: nothing; archive: nothing");
  });

  test("the reply path asks no reader", async () => {
    site(wall);
    const asked: string[] = [];
    await expect(
      webFetch("https://example.com/cookies", {
        browserFallback: false,
        ladder: [reader("renderer", { markdown: LONG }, asked)],
      }),
    ).rejects.toThrow("HTTP 403");
    expect(asked).toEqual([]);
  });
});

describe("a stored copy", () => {
  test("a recent one is taken as soon as it is found", async () => {
    site(wall);
    const asked: string[] = [];
    const r = await webFetch("https://example.com/news", {
      ladder: [
        reader("archive", { html: `<p>${LONG}</p>`, capturedAt: daysAgo(5) }, asked),
        reader("browser", { html: `<p>live ${LONG}</p>` }, asked),
      ],
    });
    expect(r.via).toBe("archive");
    expect(asked.length).toBe(1);
  });

  test("an old one waits while a live reader is tried, and loses to it", async () => {
    site(wall);
    const r = await webFetch("https://example.com/news", {
      ladder: [
        reader("archive", { html: `<p>${LONG}</p>`, capturedAt: daysAgo(400) }),
        reader("browser", { html: `<p>live ${LONG}</p>` }),
      ],
    });
    expect(r.via).toBe("browser");
    expect(r.capturedAt).toBeUndefined();
    expect(r.content).toStartWith("live");
  });

  test("an old one is still the answer when nothing live comes", async () => {
    site(wall);
    const r = await webFetch("https://example.com/news", {
      ladder: [
        reader("archive", { html: `<p>${LONG}</p>`, capturedAt: daysAgo(400) }),
        reader("browser", null),
      ],
    });
    expect(r.via).toBe("archive");
    expect(r.capturedAt).toBe(daysAgo(400));
  });

  test("its date is said above the text, where a price would be quoted from", () => {
    const stored = pageHeader({
      url: "https://example.com/p",
      title: "Boots",
      content: "",
      truncated: false,
      via: "archive",
      capturedAt: "2026-11-20",
      tried: [],
    });
    expect(stored).toContain("stored copy from 2026-11-20");
    expect(stored).toContain("Prices, stock");
    const live = pageHeader({
      url: "https://example.com/p",
      title: "Boots",
      content: "",
      truncated: false,
      via: "site",
      tried: [],
    });
    expect(live).toBe("# Boots\nhttps://example.com/p\n\n");
  });
});

describe("a page with almost nothing on it", () => {
  test("a reader that renders it wins", async () => {
    site(() => html("App", "Loading"));
    const r = await webFetch("https://example.com/app", {
      ladder: [reader("renderer", { markdown: LONG })],
    });
    expect(r.via).toBe("renderer");
    expect(r.tried[0]).toStartWith("the site gave only");
  });

  test("what the site gave is kept when no reader has more", async () => {
    site(() => html("Short", "Closed today."));
    const r = await webFetch("https://example.com/hours", {
      ladder: [reader("renderer", { markdown: "Closed today." }), reader("archive", null)],
    });
    expect(r.via).toBe("site");
    expect(r.content).toContain("Closed today.");
    expect(r.tried.length).toBe(3);
  });
});

describe("the archive reader", () => {
  test("asks for the newest copy as the site served it, and gives its date", async () => {
    const asked = site((url) =>
      url.startsWith("https://archive.org/wayback/available")
        ? Response.json({
            archived_snapshots: {
              closest: { available: true, status: "200", timestamp: "20261120101500" },
            },
          })
        : html("Sugar cookies", LONG),
    );
    const page = await archiveReader().read("https://example.com/cookies?page=2");
    expect(asked[0]).toBe(
      "https://archive.org/wayback/available?url=https%3A%2F%2Fexample.com%2Fcookies%3Fpage%3D2",
    );
    expect(asked[1]).toBe(
      "https://web.archive.org/web/20261120101500id_/https://example.com/cookies?page=2",
    );
    expect(page?.capturedAt).toBe("2026-11-20");
    expect(page?.html).toContain("Sugar cookies");
  });

  test("has nothing when the archive has no good copy", async () => {
    site(() => Response.json({ archived_snapshots: {} }));
    expect(await archiveReader().read("https://example.com/new")).toBe(null);
    site(() =>
      Response.json({
        archived_snapshots: {
          closest: { available: true, status: "403", timestamp: "20261120101500" },
        },
      }),
    );
    expect(await archiveReader().read("https://example.com/new")).toBe(null);
  });

  test("an address that carries a credential is never handed to it", async () => {
    const asked = site(() => Response.json({}));
    expect(await archiveReader().read("https://example.com/doc?key=abc123")).toBe(null);
    expect(await archiveReader().read("https://user:pw@example.com/doc")).toBe(null);
    expect(asked).toEqual([]);
    expect(carriesSecret("https://example.com/doc?token=x")).toBe(true);
    expect(carriesSecret("https://example.com/search?q=boots&page=2")).toBe(false);
  });
});

describe("Safari's engine as a reader", () => {
  // A stand-in for the compiled helper: it reads the address from standard
  // input, as the real one is given it, and prints the file named after its
  // last part. No browser engine is started.
  const dir = mkdtempSync(join(tmpdir(), "page-reader-test-"));
  const bin = join(dir, "page-reader");
  writeFileSync(
    bin,
    `#!/bin/sh\n[ "$1" = "-" ] || { echo "address on the command line"; exit 2; }\nread -r address\ncat "${dir}/\${address##*/}.json" 2>/dev/null || echo "not json"\n`,
  );
  chmodSync(bin, 0o755);
  const answer = (name: string, out: Record<string, unknown>) =>
    writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(out)}\n`);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  answer("boots", {
    title: "Boots",
    text: LONG,
    html: `<html><head><title>Boots</title></head><body><p>${LONG}</p></body></html>`,
    url: "https://example.com/boots",
  });
  answer("moved-inside", {
    title: "Dashboard",
    text: LONG,
    html: `<html><head><title>Dashboard</title></head><body><p>${LONG}</p></body></html>`,
    url: "http://127.0.0.1:4747/login",
  });
  answer("refused", { error: "the page led to a private address (127.0.0.1)" });
  answer("app", {
    title: "Shop",
    text: `Trail shoe, 165 dollars. ${LONG}`,
    html: "<html><head><title>Shop</title></head><body><shop-app></shop-app></body></html>",
    url: "https://example.com/app",
  });

  test("the page it rendered answers for the site", async () => {
    site(wall);
    const r = await webFetch("https://example.com/boots", { ladder: [safariReader({ bin })] });
    expect(r.via).toBe("safari");
    expect(r.title).toBe("Boots");
    expect(r.content).toContain("two cups of flour");
  });

  test("a page that ended up at a private address is not handed over", async () => {
    site(wall);
    await expect(
      webFetch("https://example.com/moved-inside", { ladder: [safariReader({ bin })] }),
    ).rejects.toThrow(/safari: Blocked private IP address/);
  });

  test("what the helper refused is said in its own words", async () => {
    site(wall);
    await expect(
      webFetch("https://example.com/refused", { ladder: [safariReader({ bin })] }),
    ).rejects.toThrow("safari: the page led to a private address (127.0.0.1)");
  });

  test("output that is not a page is not taken for one", async () => {
    site(wall);
    await expect(
      webFetch("https://example.com/garbage", { ladder: [safariReader({ bin })] }),
    ).rejects.toThrow("safari: the reader gave no page");
  });

  test("without the helper it has nothing, and the next reader is asked", async () => {
    site(wall);
    const r = await webFetch("https://example.com/boots", {
      ladder: [
        safariReader({ bin: join(dir, "not-built") }),
        reader("renderer", { markdown: LONG }),
      ],
    });
    expect(r.via).toBe("renderer");
    expect(r.tried[1]).toBe("safari: nothing");
  });

  test("a page built of components gives the text a person would see", async () => {
    site(wall);
    const r = await webFetch("https://example.com/app", { ladder: [safariReader({ bin })] });
    expect(r.via).toBe("safari");
    expect(r.content).toStartWith("Trail shoe, 165 dollars.");
  });
});

describe("what each site needs is remembered", () => {
  const dir = mkdtempSync(join(tmpdir(), "site-routes-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const DAY = 86_400_000;
  let now = Date.parse("2026-12-25T12:00:00Z");
  const routes = () => new SiteRoutes(dir, () => now);
  const browser = (page: ReadPage | null, asked: string[]): PageReader => ({
    ...reader("safari", page, asked),
    browser: true,
  });

  test("a site that needed the browser is opened there at once, by any conversation", async () => {
    const plain = site(wall);
    const opened: string[] = [];
    const ladder = [browser({ markdown: LONG }, opened)];
    await webFetch("https://example.com/one", { ladder, routes: routes() });
    expect([plain.length, opened.length]).toEqual([1, 1]);
    const again = await webFetch("https://example.com/two", { ladder, routes: routes() });
    expect(again.via).toBe("safari");
    expect(again.tried).toEqual([]);
    expect([plain.length, opened.length]).toEqual([1, 2]);
  });

  test("a file is still asked for plainly there", async () => {
    const plain = site(
      () => new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    const r = await webFetch("https://example.com/data.json", {
      ladder: [browser({ markdown: LONG }, [])],
      routes: routes(),
    });
    expect([r.via, plain.length]).toEqual(["site", 1]);
    expect(routes().needsBrowser(new URL("https://example.com/one"))).toBe(true);
  });

  test("when the browser fails there, the site is asked, and what worked is kept", async () => {
    site(() => html("Open again", LONG));
    const r = await webFetch("https://example.com/three", {
      ladder: [browser(null, [])],
      routes: routes(),
    });
    expect([r.via, r.tried]).toEqual(["site", ["safari: nothing"]]);
    expect(routes().needsBrowser(new URL("https://example.com/three"))).toBe(false);
  });

  test("two weeks on, the site is asked plainly again", () => {
    routes().learn(new URL("https://example.com/"), "browser");
    now += 13 * DAY;
    expect(routes().needsBrowser(new URL("https://example.com/"))).toBe(true);
    now += 2 * DAY;
    expect(routes().needsBrowser(new URL("https://example.com/"))).toBe(false);
  });

  test("a private address is refused before the browser is started", async () => {
    routes().learn(new URL("http://127.0.0.1/"), "browser");
    const opened: string[] = [];
    await expect(
      webFetch("http://127.0.0.1/admin", {
        ladder: [browser({ markdown: LONG }, opened)],
        routes: routes(),
      }),
    ).rejects.toThrow(/private/i);
    expect(opened).toEqual([]);
  });

  test("a damaged file is the same as none", () => {
    writeFileSync(join(dir, "state", "web-routes.json"), "{not json");
    expect(routes().needsBrowser(new URL("https://example.com/"))).toBe(false);
  });
});

describe("a PDF", () => {
  test.skipIf(!Bun.which("pdftotext"))("comes back as its text", async () => {
    // The smallest PDF with one line of text on it.
    const pdf = [
      "%PDF-1.4",
      "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj",
      "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj",
      "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj",
      "4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 20 50 Td (Passport fee 130) Tj ET\nendstream endobj",
      "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj",
      "trailer<</Root 1 0 R>>",
      "%%EOF",
    ].join("\n");
    expect(await pdfToText(new TextEncoder().encode(pdf))).toContain("Passport fee 130");
    site(() => new Response(pdf, { headers: { "content-type": "application/pdf" } }));
    const r = await webFetch("https://example.com/fees.pdf", { ladder: [] });
    expect(r.content).toContain("Passport fee 130");
  });
});

describe("one tool to search and one to read", () => {
  const prompt = readFileSync(join(import.meta.dir, "..", "src/model/system-prompt.ts"), "utf8");
  const tool = readFileSync(join(import.meta.dir, "..", "src/mcp/tools/web.ts"), "utf8");

  test("three ways to a page: the site, the browser here, a stored copy", () => {
    const fetchSource = readFileSync(join(import.meta.dir, "..", "src/web/fetch.ts"), "utf8");
    expect(fetchSource).toContain("[safariReader(), archiveReader(), ...(opts.readers ?? [])]");
  });

  test("the prompt sends no one to a second reading tool", () => {
    expect(prompt).not.toContain("`cf_markdown(");
    expect(prompt).not.toContain("`cf_content(");
    expect(prompt).not.toContain("use `WebSearch` / `WebFetch`");
    expect(prompt).toContain("never retry the same address with another tool");
  });

  test("the tool and its background form read through the same door", () => {
    expect(tool).toContain("await readPage(ctx.config, args.url");
    const bg = readFileSync(join(import.meta.dir, "..", "src/background/registry.ts"), "utf8");
    expect(bg).toContain("await readPage(ctx.config, url");
    expect(tool + bg).not.toContain("webFetch(");
  });
});

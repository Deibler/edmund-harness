import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unreadablePageText } from "../src/mcp/tools/web.ts";
import { looksBlocked, renderInBrowser } from "../src/web/fetch.ts";

describe("a wall is not the page", () => {
  test("block-page titles seen on real sites read as blocked", () => {
    // Titles headless Chrome got back on 2026-10-25.
    expect(looksBlocked("Blocked - Indeed.com", "")).toBe(true);
    expect(looksBlocked("Error Page | eBay", "")).toBe(true);
    expect(looksBlocked("Just a moment...", "")).toBe(true);
    expect(looksBlocked("Access Denied", "")).toBe(true);
  });

  test("a real page is not blocked", () => {
    expect(looksBlocked("Microwaves - The Home Depot", "x".repeat(5000))).toBe(false);
    expect(looksBlocked("How to graft an apple tree", "Grafting joins a scion to rootstock.")).toBe(
      false,
    );
  });

  test("a short challenge body with no telling title is blocked", () => {
    expect(looksBlocked(null, "Please enable JavaScript and cookies to continue")).toBe(true);
    // Two walls a reader brought back as the page on 2026-12-05.
    expect(looksBlocked("Reddit - Prove your humanity", "")).toBe(true);
    expect(
      looksBlocked(
        null,
        "If you are a reader experiencing an access issue, please contact support. To help us troubleshoot more quickly, you may include your IP address.",
      ),
    ).toBe(true);
    // A shop that answered a search with its sign-in page (2026-12-05).
    expect(
      looksBlocked("Sign in or Register | eBay", "Hello. Sign in to eBay or create an account."),
    ).toBe(true);
    expect(looksBlocked("Sign in to your library card: a guide", "x".repeat(5000))).toBe(false);
    // The same words quoted in a long article are not a wall.
    expect(
      looksBlocked(
        "How sites tell people from bots",
        `${"Some sites ask you to press and hold a button. ".repeat(60)}`,
      ),
    ).toBe(false);
  });

  test("no Chrome means no fallback, not a crash", async () => {
    expect(await renderInBrowser("https://example.com", { chromeBin: "/nonexistent/chrome" })).toBe(
      null,
    );
  });
});

describe("the model is told it has not seen an unreadable page", () => {
  test("the failure text forbids filling the gap from the title", () => {
    const text = unreadablePageText("https://example.com/item/1", "HTTP 403");
    expect(text).toStartWith("COULD NOT READ https://example.com/item/1 (HTTP 403).");
    expect(text).toContain("You have not seen this page.");
    expect(text).toContain("do not fill them in from a title or search snippet");
    // The backups are a skill, and the moment a page fails is when it is wanted.
    expect(text).toContain('`read_skill("lookup")`');
  });

  test("web_fetch uses it for every non-security failure", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src/mcp/tools/web.ts"), "utf8");
    expect(src).toContain("unreadablePageText(args.url, msg)");
    expect(src).not.toContain("`Fetch failed: ${msg}`");
  });

  test("the reply-path prefetch never waits on a browser and says when it could not read", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src/web/link-prefetch.ts"), "utf8");
    expect(src).toContain("browserFallback: false");
    expect(src).toContain("You have not seen it");
  });
});

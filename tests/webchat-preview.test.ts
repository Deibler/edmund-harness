/** What a link to the site says of itself where it is sent. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pageWithPreview } from "../dashboard/server/link-preview.ts";
import { ChatSite, ORIGIN } from "./helpers/chat-site.ts";
import { PEOPLE } from "./helpers/chat-world.ts";

let site: ChatSite;
beforeEach(() => {
  site = new ChatSite();
  writeFileSync(
    join(site.world.deps.distDir, "chat.html"),
    "<!doctype html><html><head><title>Edmund</title></head><body></body></html>",
  );
});
afterEach(() => site.close());

const page = async (path: string, cookie?: string) =>
  (await site.ask(path, cookie ? { cookie } : {})).text();
const tagOf = (html: string, key: string) =>
  new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`).exec(html)?.[1];

describe("a link to the site", () => {
  test("has a title, a line and a picture, and the one Edmund sends has its own", async () => {
    const [home, invitation] = [await page("/"), await page("/open")];
    for (const html of [home, invitation]) {
      expect(html.indexOf("og:title")).toBeLessThan(html.indexOf("</head>"));
      expect(tagOf(html, "og:description")).toBeTruthy();
      expect(tagOf(html, "twitter:card")).toBe("summary_large_image");
      expect(tagOf(html, "og:image")).toStartWith(`${ORIGIN}/brand/`);
    }
    expect(tagOf(home, "og:url")).toBe(`${ORIGIN}/`);
    expect(tagOf(home, "og:title")).not.toBe(tagOf(invitation, "og:title"));
    expect(tagOf(home, "og:image")).not.toBe(tagOf(invitation, "og:image"));
  });

  test("its pictures are there for whoever is not signed in, small enough to be shown", async () => {
    for (const path of ["/", "/open"]) {
      const image = new URL(tagOf(await page(path), "og:image")!);
      const res = await site.ask(image.pathname);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/jpeg");
      expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      expect((await res.arrayBuffer()).byteLength).toBeLessThan(300_000);
    }
  });

  test("says the same to everyone: nothing of whose browser asks", async () => {
    const { cookie } = site.world.signIn(PEOPLE.operator.handle);
    expect(await page("/", cookie)).toBe(await page("/"));
  });

  test("a portal's says nothing of its address, which is the key to it", async () => {
    const { distDir } = site.world.deps;
    writeFileSync(join(distDir, "index.html"), "<html><head></head><body></body></html>");
    const html = (await pageWithPreview({ distDir, page: "portal", origin: ORIGIN }))!;
    expect(tagOf(html, "og:image")).toStartWith(`${ORIGIN}/brand/`);
    expect(tagOf(html, "og:url")).toBeUndefined();
  });

  test("may be read by what makes the preview, and is never listed", async () => {
    const robots = await page("/robots.txt");
    expect(robots).toContain("Allow: /open$");
    expect(robots).toContain("Disallow: /\n");
    expect((await site.ask("/open")).headers.get("x-robots-tag")).toContain("noindex");
  });
});

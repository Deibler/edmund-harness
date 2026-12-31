/** Markdown on the website: anybody can have written it, and it is only ever shown. */
import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Markdown } from "../dashboard/user-web/src/components/Markdown.tsx";
import { hostBehind, linkTo, readMarkdown } from "../dashboard/user-web/src/lib/markdown.ts";
import { workMs } from "./helpers/speed.ts";

const site = createRequire(join(import.meta.dir, "../dashboard/user-web/package.json"));
const { renderToStaticMarkup } = site("react-dom/server") as {
  renderToStaticMarkup: (element: unknown) => string;
};
const draw = (text: string) =>
  renderToStaticMarkup(site("react").createElement(Markdown, { text }));

describe("a text made to break the page", () => {
  test("is shown, however deep it goes", () => {
    for (const deep of [">", "> ", "- ", "1. ", "*a _b "]) {
      for (const times of [500, 6_000, 40_000]) {
        const html = draw(`${deep.repeat(times)}the end\n\nand after`);
        expect(html).toContain("the end");
        expect(html).toContain("and after");
        const levels = html.match(/<(blockquote|ul|ol|em)>/g)?.length ?? 0;
        expect(levels).toBeLessThanOrEqual(60);
      }
    }
  });

  test("nor when it goes a level deeper with every line", () => {
    const lines = Array.from({ length: 150 }, (_, i) => `${"  ".repeat(i)}- level ${i}`);
    const html = draw(lines.join("\n"));
    expect(html.match(/<ul>/g)!.length).toBeLessThanOrEqual(40);
    expect(html).toContain("level 149");
  });

  test("what people do write is drawn as before", () => {
    const list = Array.from({ length: 8 }, (_, i) => `${"  ".repeat(i)}- level ${i}`).join("\n");
    expect(draw(list).match(/<ul>/g)).toHaveLength(8);
    expect(draw("> > a **b** `c`")).toContain(
      "<blockquote><blockquote><p>a <strong>b</strong> <code>c</code></p></blockquote></blockquote>",
    );
    expect(draw("| a | b |\n|---|--:|\n| **1** | 2 |")).toContain("<strong>1</strong>");
  });

  test("a long run of spaces is read at once", () => {
    const reading = workMs(() => {
      readMarkdown(`a${" ".repeat(400_000)}b`);
      readMarkdown(`${`a${" ".repeat(399)}`.repeat(200)}b`);
    });
    expect(reading).toBeLessThan(1_000);
  });
});

describe("a link", () => {
  test("whose words are another address says where it goes", () => {
    const html = draw("[https://bank.example](https://evil.example/x)");
    expect(html).toContain('<span class="link-host"> (evil.example)</span>');
    const evil = "https://evil.example/login";
    const addresses = [
      "bank.example",
      "www.bank.example/a",
      "**bank.example**",
      "bank\u200b.example",
    ];
    for (const words of addresses) expect(hostBehind(words, evil)).toBe("evil.example");
    const tricky = "https://bank.example@evil.example/";
    expect(hostBehind(tricky, tricky)).toBe("evil.example");
    expect(hostBehind("evil.example", "https://evil.example.other.example/")).toBe(
      "evil.example.other.example",
    );
  });

  test("with ordinary words, or its own address, is left as it is", () => {
    const own = "https://www.shop.example/a?b=c";
    for (const words of ["Order it here", "shop.example", own, "3.5 miles", "Dr. Smith"]) {
      expect(hostBehind(words, own)).toBeNull();
    }
    expect(hostBehind("shop.example", "https://help.shop.example/")).toBeNull();
    expect(hostBehind("a@b.example", "mailto:c@d.example")).toBeNull();
  });

  test("goes to the web, mail or a phone, and writes no text for them", () => {
    expect(linkTo("sms:+15550100001&body=OK")).toBe("sms:+15550100001");
    expect(linkTo("SMS:+15550100001?body=OK")).toBe("SMS:+15550100001");
    expect(linkTo("mailto:a@b.example?subject=Hi")).toBe("mailto:a@b.example?subject=Hi");
    expect(linkTo("tel:+15550100001")).toBe("tel:+15550100001");
    const others = ["javascript:alert(1)", "JaVaScRiPt:1", " javascript:1", "data:text/html,1"];
    for (const href of [...others, "file:///etc/passwd", "x-apple:1"]) {
      expect(linkTo(href)).toBeNull();
    }
    expect(draw("[a](javascript:alert(1))")).not.toContain("<a");
  });
});

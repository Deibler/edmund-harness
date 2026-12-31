/** The page in a real browser. In files of their own, since a browser is most of the time. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PageChecker } from "../../../src/ideation/page-check.ts";
import { wrapped } from "../index.ts";
import { collect } from "../src/collect.ts";
import { type Theme, render, themes, withPlaybackCheck } from "../src/render.ts";
import { checkScenes } from "../src/scenes.ts";
import { validate } from "../src/story.ts";
import {
  config,
  dm,
  group,
  groupStory,
  illustratedMap,
  inItsOwnWorld,
  now,
  root,
  story,
  year,
} from "./_world.ts";

inItsOwnWorld();

test.skipIf(!PageChecker.available())(
  "all recipient themes pass the real sandboxed phone check",
  async () => {
    const page = validate(collect(config, group, year, now, false), groupStory());
    const checker = await PageChecker.launch();
    try {
      for (const theme of Object.keys(themes) as Theme[]) {
        const result = await checker.check(render(page, theme), {
          settleMs: 300,
          layout: "wrapped",
        });
        expect(result.problems).toEqual([]);
      }
    } finally {
      await checker.close();
    }
  },
);

// A CI machine was slow with the fonts, and the last chapter was 20 px from
// where the page had it: three good Wrappeds were turned down (2026-12-31).
test.skipIf(!PageChecker.available())(
  "a font that arrives late moves the chapters, and the page and its check both follow",
  async () => {
    const page = validate(collect(config, dm, year, now, false), story);
    const html = render(page, "sky", [], checkScenes(story, illustratedMap()));
    const first = (script: string) =>
      html.replace("</body>", () => `<script>${script}</script></body>`);
    const heard = first(`chapters[8].style.paddingBottom = "20px";
      document.fonts.dispatchEvent(new Event("loadingdone"));
      if (starts[9] !== chapters[9].offsetTop) throw new Error("the page did not follow");`);
    // The check makes a canvas before it looks: the chapter grows under it.
    const during = first(`const make = document.createElement.bind(document);
      let grown = 0;
      document.createElement = (tag) => {
        chapters[8].style.paddingBottom = (grown += 20) + "px";
        return make(tag);
      };`);
    const checker = await PageChecker.launch();
    try {
      for (const late of [heard, withPlaybackCheck(during, story.preview)]) {
        const result = await checker.check(late, { settleMs: 300, layout: "wrapped" });
        expect(result.problems).toEqual([]);
      }
    } finally {
      await checker.close();
    }
  },
);

test.skipIf(!PageChecker.available())(
  "manual preview requires a second read and modifications invalidate a reviewed version",
  async () => {
    const dir = join(root, "review");
    mkdirSync(dir);
    writeFileSync(join(dir, "story.json"), JSON.stringify(story));
    writeFileSync(join(dir, "scenes.json"), JSON.stringify(illustratedMap()));
    await wrapped(config, dm, year, dir, { action: "preview" });
    const preview = await Bun.file(join(dir, "review.json")).json();
    const op = {
      action: "queue" as const,
      approval: preview.versions.sky,
      theme: "sky" as const,
      when: "reply" as const,
    };
    await expect(wrapped(config, dm, year, dir, op)).rejects.toThrow("independent");
    writeFileSync(join(dir, "review.json"), JSON.stringify({ ...preview, editor: "model" }));
    const original = await Bun.file(join(dir, "sky.jpg")).bytes();
    writeFileSync(join(dir, "sky.jpg"), await Bun.file(join(dir, "grooves.jpg")).bytes());
    await expect(wrapped(config, dm, year, dir, op)).rejects.toThrow("exact page");
    writeFileSync(join(dir, "sky.jpg"), original);
    writeFileSync(join(dir, "sky.html"), "out of date");
    await expect(wrapped(config, dm, year, dir, op)).rejects.toThrow("exact page");
  },
);

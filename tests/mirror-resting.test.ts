import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Look } from "../integrations/mirror/src/reel.ts";
import {
  RESTING_ID,
  gentle,
  prepareResting,
  restingCrop,
} from "../integrations/mirror/src/resting.ts";

const NOW = Date.parse("2026-03-04T15:00:00Z");
const root = mkdtempSync(join(tmpdir(), "resting-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const source = join(root, "photo.jpg");
execFileSync("ffmpeg", [
  "-loglevel",
  "error",
  "-y",
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=1536x864",
  "-frames:v",
  "1",
  "-q:v",
  "2",
  source,
]);
const look: Look = {
  width: 1536,
  height: 864,
  words: 0,
  collage: false,
  drawn: false,
  faces: [],
  salient: [],
} as Look;

const feed = (titles: string[], hours = 2) =>
  `<rss>${titles
    .map(
      (t, i) =>
        `<item><title>${t}</title><link>https://news.example/${i}-${t.length}</link><pubDate>${new Date(NOW - hours * 3_600_000).toUTCString()}</pubDate><media:content url="https://img.example/${i}.jpg" width="1536"/></item>`,
    )
    .join("")}</rss>`;

function world(xml: string) {
  const put: Array<Record<string, any>> = [];
  const removed: string[] = [];
  const store = {
    upsertContent: (content: Record<string, any>) => put.push(content),
    removeContent: (id: string) => removed.push(id),
  } as never;
  const fetch = (async (url: string) =>
    url.includes("img.example")
      ? new Response(readFileSync(source))
      : new Response(url.includes("nasa") ? xml : "<rss/>")) as never;
  const deps = {
    dir: join(root, `w${Math.random()}`),
    store,
    fetch,
    look: async () => look,
    now: () => NOW,
    upload: async () => "http://127.0.0.1:8789/asset/abc.jpg",
  };
  return { put, removed, deps };
}

describe("resting news", () => {
  test("harm and politics stay off the resting screen", () => {
    for (const title of [
      "Twelve killed as floods hit the coast",
      "A painter remembered",
      "Election results are in",
    ])
      expect(gentle(title)).toBe(false);
    expect(gentle("A telescope caught a star being born")).toBe(true);
    expect(gentle("x".repeat(73))).toBe(false);
  });

  test("puts one gentle story up with its picture, and takes turns next time", async () => {
    const w = world(
      feed(["Wildfire spreads", "An old pear tree fruits again", "A new moth is found"]),
    );
    expect(await prepareResting(w.deps)).toBe("shown");
    expect(await prepareResting(w.deps)).toBe("shown");
    const shown = w.put.map((c) => c.props.stories[0].headline);
    expect(shown).toEqual(["An old pear tree fruits again", "A new moth is found"]);
    expect(w.put[0]).toMatchObject({
      id: RESTING_ID,
      component: "story_list",
      lifespan: "session",
      expiresAtMs: NOW + 3 * 3_600_000,
    });
    expect(w.put[0]!.props.stories[0]).toMatchObject({ source: "NASA", age: "2 hr ago" });
  });

  test("with nothing gentle there is no news picture", async () => {
    const w = world(feed(["Storm warnings widen"]));
    expect(await prepareResting(w.deps)).toBe("none");
    expect(w.removed).toEqual([RESTING_ID]);
    expect(w.put).toEqual([]);
  });

  test("with the feeds unreachable what is up is left alone", async () => {
    const w = world("");
    const fetch = (async () => {
      throw new Error("offline");
    }) as never;
    expect(await prepareResting({ ...w.deps, fetch })).toBe("unreachable");
    expect(w.removed).toEqual([]);
  });

  test("a face the faded edges would swallow drops the picture", () => {
    expect(restingCrop({ ...look, faces: [[0.4, 0.02, 0.2, 0.9]] } as Look)).toBeNull();
    expect(restingCrop({ ...look, faces: [[0.4, 0.3, 0.15, 0.25]] } as Look)).not.toBeNull();
    expect(restingCrop({ ...look, width: 600, height: 400 } as Look)).toBeNull();
  });
});

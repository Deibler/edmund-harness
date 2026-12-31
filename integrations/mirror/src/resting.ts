/**
 * The resting screen's news: one gentle story with its picture, put on the
 * glass ahead of time and renewed about once an hour.
 *
 * It is up without anyone asking, in a kitchen, so it takes science, nature and
 * arts only and nothing that reads as harm or politics. When no story passes,
 * there is no news picture.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "../../../src/config/config.ts";
import { log } from "../../../src/util/log.ts";
import { writeJsonState } from "../../../src/util/state-file.ts";
import { publishMirrorAsset } from "./assets.ts";
import { measuredTreatment } from "./luminance.ts";
import { ago, readyDir } from "./ready.ts";
import {
  type Candidate,
  type Feed,
  type Look,
  duplicate,
  keyOf,
  parseFeed,
  visionLook,
} from "./reel.ts";
import type { MirrorStore } from "./store.ts";

export const RESTING_ID = "ready:resting";

const RESTING_FEEDS: Feed[] = [
  { name: "NASA", url: "https://www.nasa.gov/feeds/iotd-feed/" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml" },
  { name: "The New York Times", url: "https://rss.nytimes.com/services/xml/rss/nyt/Science.xml" },
  { name: "The New York Times", url: "https://rss.nytimes.com/services/xml/rss/nyt/Arts.xml" },
];

/** A word of harm, loss or politics keeps a headline off the resting screen. */
const HARD =
  /\b(dead|dea(th|ths)|die[ds]?|dying|kill\w*|murder\w*|shoot\w*|shot|war|strikes?|attack\w*|bomb\w*|missile\w*|crash\w*|fire[sd]?|wildfire\w*|flood\w*|storm\w*|quake\w*|earthquake\w*|hurricane\w*|disaster\w*|victim\w*|abuse\w*|assault\w*|rape\w*|suicide\w*|cancer|disease|virus|outbreak|arrest\w*|charged|trial|court|lawsuit|jail\w*|prison\w*|crisis|violence|hostage\w*|protest\w*|extinct\w*|loss|lost|mourn\w*|obituary|funeral|remember\w*|election|trump|gaza|israel|ukraine|russia)\b/i;

/** Two lines of the glass, three at a push. */
const MAX_HEADLINE = 72;
const MAX_AGE_MS = 48 * 3_600_000;
/** The window the screen shows it through. */
const W = 1080;
const H = 600;
const MAX_UPSCALE = 1.22;
const EVERY_MS = 60 * 60_000;
/** Outlasts a missed hour, then goes rather than grow old on the glass. */
const STAYS_MS = 3 * 60 * 60_000;
/** Stories shown this recently are passed over while there is another. */
const REMEMBERED = 12;

export const gentle = (title: string): boolean => title.length <= MAX_HEADLINE && !HARD.test(title);

/**
 * The part of a picture to keep, or null when it would be soft, is not a
 * photograph, or a face would be cut or lost in the faded edges.
 */
export function restingCrop(look: Look) {
  const { width, height } = look;
  if (look.words > 0.04 || look.collage || look.drawn) return null;
  const scale = Math.max(W / width, H / height);
  if (scale > MAX_UPSCALE) return null;
  const scaleW = 2 * Math.round((width * scale) / 2);
  const scaleH = 2 * Math.round((height * scale) / 2);
  const faces = look.faces.filter((box) => box[3]! >= 0.045);
  const boxes = faces.length ? faces : look.salient;
  const edge = (from: 0 | 1, size: number) =>
    boxes.length
      ? {
          low: Math.min(...boxes.map((b) => b[from]!)) * size,
          high: Math.max(...boxes.map((b) => b[from]! + b[from + 2]!)) * size,
        }
      : { low: size / 2, high: size / 2 };
  const across = edge(0, scaleW);
  const down = edge(1, scaleH);
  const place = (low: number, high: number, room: number, window: number) =>
    Math.round(Math.max(0, Math.min(room - window, (low + high) / 2 - window / 2)));
  const x = place(across.low, across.high, scaleW, W);
  const y = place(down.low, down.high, scaleH, H);
  if (faces.length) {
    const clear =
      across.low - x >= W * 0.09 &&
      across.high - x <= W * 0.91 &&
      down.low - y >= H * 0.1 &&
      down.high - y <= H * 0.72;
    if (!clear) return null;
  }
  return { scaleW, scaleH, x, y };
}

export type RestingDeps = {
  dir: string;
  store: MirrorStore;
  upload: (path: string) => Promise<string>;
  fetch?: typeof fetch;
  look?: (path: string) => Promise<Look>;
  now?: () => number;
};

const AGENT = { "User-Agent": "mirror-newsreel/1.0" };
const run = promisify(execFile);

function shownBefore(path: string): string[] {
  try {
    const keys = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(keys) ? keys.filter((k) => typeof k === "string") : [];
  } catch {
    return [];
  }
}

export async function prepareResting(deps: RestingDeps): Promise<"shown" | "none" | "unreachable"> {
  const now = deps.now?.() ?? Date.now();
  const get = deps.fetch ?? fetch;
  const look = deps.look ?? visionLook(deps.dir);
  let answered = 0;
  const feeds = await Promise.all(
    RESTING_FEEDS.map(async (feed) => {
      try {
        const response = await get(feed.url, {
          headers: AGENT,
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) return [];
        answered += 1;
        return parseFeed(await response.text(), feed.name, now, MAX_AGE_MS);
      } catch {
        return [];
      }
    }),
  );
  // Offline is not "nothing gentle today": what is up stays until its time.
  if (!answered) return "unreachable";

  const candidates: Candidate[] = [];
  for (let i = 0; i < Math.max(0, ...feeds.map((f) => f.length)); i += 1) {
    for (const feed of feeds) {
      const next = feed[i];
      if (next && gentle(next.title) && !candidates.some((c) => duplicate(c.title, next.title)))
        candidates.push(next);
    }
  }
  mkdirSync(deps.dir, { recursive: true });
  const memory = join(deps.dir, "resting.json");
  const seen = shownBefore(memory);
  // Unseen first; then the one shown longest ago.
  const age = (c: Candidate) => seen.lastIndexOf(keyOf(c.link));
  candidates.sort((a, b) => age(a) - age(b));

  const raw = join(deps.dir, "resting.src");
  const cut = join(deps.dir, "resting.jpg");
  try {
    for (const story of candidates.slice(0, 16)) {
      try {
        const response = await get(story.image, {
          headers: AGENT,
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) continue;
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length < 20_000 || bytes.length > 12_000_000) continue;
        writeFileSync(raw, bytes);
        const crop = restingCrop(await look(raw));
        if (!crop || (await measuredTreatment(raw)) === "chart") continue;
        await run(
          "ffmpeg",
          [
            "-loglevel",
            "error",
            "-y",
            "-i",
            raw,
            "-frames:v",
            "1",
            "-vf",
            `scale=${crop.scaleW}:${crop.scaleH}:flags=lanczos,crop=${W}:${H}:${crop.x}:${crop.y}`,
            "-q:v",
            "4",
            cut,
          ],
          { timeout: 30_000 },
        );
        const image = await deps.upload(cut);
        deps.store.upsertContent(
          {
            id: RESTING_ID,
            component: "story_list",
            presentation: "widget",
            zone: "lower_third",
            lifespan: "session",
            priority: 30,
            expiresAtMs: now + STAYS_MS,
            props: {
              stories: [
                {
                  headline: story.title,
                  source: story.source,
                  age: ago(story.publishedAtMs, now),
                  image,
                },
              ],
            },
          } as never,
          "ready.resting",
        );
        writeJsonState(memory, [...seen, keyOf(story.link)].slice(-REMEMBERED));
        return "shown";
      } catch (error) {
        log.warn("mirror", `resting story skipped: ${String(error).slice(0, 120)}`);
      }
    }
  } finally {
    rmSync(raw, { force: true });
    rmSync(cut, { force: true });
  }
  deps.store.removeContent(RESTING_ID, "ready.resting");
  return "none";
}

/** Renews it while the mirror runs. */
export function startResting(
  config: Config,
  deps: { store: MirrorStore; flush: () => void },
): { stop: () => void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const again = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void cycle(), ms);
    timer.unref?.();
  };
  const cycle = async () => {
    try {
      const out = await prepareResting({
        dir: readyDir(config),
        store: deps.store,
        // With the newsreel's pictures, which the mirror already tidies: one on
        // the glass is kept, the rest go.
        upload: async (path) => (await publishMirrorAsset(path, config, "newsreel")).url,
      });
      if (out === "shown") deps.flush();
      else log.info("mirror", `resting news: ${out}`);
    } catch (error) {
      log.warn("mirror", `resting news failed: ${String(error).slice(0, 200)}`);
    }
    again(EVERY_MS);
  };
  // After the newsreel's first pass, so the picture reader is built once.
  again(90_000);
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

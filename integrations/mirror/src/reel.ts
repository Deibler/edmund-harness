/**
 * The newsreel, made before anyone asks: stories from public feeds, each with a
 * picture already cut for the glass and already on the mirror.
 *
 * Nothing here calls a model. A headline is the publisher's own words or the
 * story is left out: it is never rewritten or cut short.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { measuredTreatment } from "./luminance.ts";

const run = promisify(execFile);

export type Feed = { name: string; url: string };

export const DEFAULT_FEEDS: Feed[] = [
  { name: "The New York Times", url: "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml" },
  { name: "NBC News", url: "https://feeds.nbcnews.com/nbcnews/public/news" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml" },
];

/** More than one reel needs, so a second showing has something new. */
const POOL = 14;
/** Fewer than this is not a newsreel: the last good one stays. */
const ENOUGH = 4;
const MAX_AGE_MS = 26 * 3_600_000;
/** Longer than this does not fit four lines of the glass. */
const MAX_HEADLINE = 100;
/** Glass pixels the picture is shown at, and the room its slow movement needs. */
const GLASS_W = 1080;
const ZOOM = 1.06;
const MAX_W = 1240;
const MAX_UPSCALE = 1.22;

export type Candidate = {
  title: string;
  link: string;
  source: string;
  publishedAtMs: number;
  image: string;
};

export type Picture = {
  /** The prepared file's size. */
  w: number;
  h: number;
  /** Height of the window it is shown through; the window is 1080 wide. */
  frame: number;
  motion: "push" | "drift-left" | "drift-right";
};

export type Story = Omit<Candidate, "image"> & Picture & { key: string; image: string };
export type Reel = { preparedAtMs: number; stories: Story[] };

export type Look = {
  width: number;
  height: number;
  faces: number[][];
  salient: number[][];
  words: number;
  /** Several pictures pasted into one. */
  collage?: boolean;
  drawn?: boolean;
};

// ---- feeds ----

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  ndash: "–",
  mdash: "—",
  hellip: "…",
};

function decode(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number(name.slice(1));
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** The publisher's largest still for one item, at a size the glass can use. */
function pictureOf(item: string): string | null {
  let best: { url: string; width: number } | null = null;
  for (const [tag] of item.matchAll(/<(?:media:content|media:thumbnail|enclosure)\b[^>]*>/g)) {
    const url = decode(/\burl="([^"]+)"/.exec(tag)?.[1] ?? "");
    if (!/^https:\/\//.test(url) || /\.(m3u8|mp4|webm)(\?|$)/i.test(url)) continue;
    const width = Number(/\bwidth="(\d+)"/.exec(tag)?.[1] ?? 1);
    if (!best || width > best.width) best = { url, width };
  }
  if (!best) return null;
  // The BBC's picture server takes the width in the path; the feed names 240.
  return best.url.replace(/(ichef\.bbci\.co\.uk\/ace\/standard)\/\d+\//, "$1/1536/");
}

/** Not news to watch: opinion, shopping, live pages, quizzes, listings. */
const SKIP_LINK =
  /\/(opinion|select|shopping|live|quiz|interactive|briefing|podcasts?|video|videos|av)\//i;
const SKIP_TITLE =
  /^(watch|listen|live|quiz|opinion)\b|live updates|\bsale\b|save up to|\bdeals?\b.*\b(off|shop)|status conference|\||\?$|^here'?s |^what (to know|we know|just happened)|in pictures|photos of the|in maps\b|maps and (images|charts)|in charts/i;
/** A headline that quotes a slur does not go on a kitchen wall. */
const SKIP_WORDS = /\b(retards?|sluts?|whores?|n-word|f\*+)\b/i;
/** What the publisher says is not a photograph. */
const SKIP_CREDIT =
  /<media:(?:credit|description)[^>]*>[^<]*\b(illustration|graphic|satellite image|map)\b/i;
/** A drawing with words on it is not a photograph. */
const SKIP_PICTURE = /graphic|logo|placeholder|generic|promo|default[-_]?image|snapchat-facebook/i;

export function parseFeed(
  xml: string,
  source: string,
  now: number,
  maxAgeMs = MAX_AGE_MS,
): Candidate[] {
  const out: Candidate[] = [];
  for (const item of xml.split(/<item[\s>]/).slice(1)) {
    const field = (tag: string) =>
      decode(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(item)?.[1] ?? "");
    const title = field("title");
    const link = field("link");
    const publishedAtMs = Date.parse(field("pubDate") || field("dc:date"));
    const image = pictureOf(item);
    if (!title || title.length > MAX_HEADLINE || !image || !Number.isFinite(publishedAtMs))
      continue;
    if (now - publishedAtMs > maxAgeMs || publishedAtMs - now > 3_600_000) continue;
    if (SKIP_LINK.test(link) || SKIP_TITLE.test(title) || SKIP_WORDS.test(title)) continue;
    if (SKIP_PICTURE.test(image) || SKIP_CREDIT.test(item)) continue;
    out.push({ title, link, source, publishedAtMs, image });
  }
  return out;
}

// ---- which stories are the same ----

const COMMON = new Set(
  (
    "about after again against amid another back been before being begin begins between could dead dies during " +
    "first five four from have here into just last more most news next over plans report says said " +
    "since than that their there these they this three through time today trump president under until " +
    "what when where which while with would year years your week " +
    "american americans people united states officials"
  ).split(" "),
);

export function stems(title: string): Set<string> {
  const words =
    title
      .toLowerCase()
      .replace(/[’']s\b/g, "")
      .match(/[a-z]{3,}/g) ?? [];
  return new Set(words.filter((w) => w.length > 3 && !COMMON.has(w)).map((w) => w.slice(0, 5)));
}

// "Cuba" and "Cuban" are one word here: either may open the other.
function shared(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const word of a)
    if ([...b].some((other) => other.startsWith(word) || word.startsWith(other))) n += 1;
  return n;
}

/** The same story told twice. */
export function duplicate(a: string, b: string): boolean {
  const x = stems(a);
  const y = stems(b);
  const n = shared(x, y);
  return n >= 3 || (n >= 2 && n / Math.min(x.size, y.size) >= 0.4);
}

/** The same subject: one reel carries it once. */
export function sameSubject(a: string, b: string): boolean {
  return shared(stems(a), stems(b)) > 0;
}

export const keyOf = (link: string): string =>
  createHash("sha256")
    .update(link.replace(/[?#].*$/, ""))
    .digest("hex")
    .slice(0, 16);

// ---- the picture ----

export type Crop = Picture & { scaleW: number; scaleH: number; x: number; y: number };

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const even = (value: number) => 2 * Math.round(value / 2);

/**
 * How one picture fills the glass, or null when it cannot without being soft
 * or cutting a face. `turn` alternates the movement from story to story.
 */
export function fit(look: Look, turn: number): Crop | null {
  const { width, height } = look;
  if (width < 1000 || height < 660 || look.words > 0.04 || look.collage || look.drawn) return null;
  const frame = even(clamp(height * 1.1, 720, 1240));
  const needH = even(frame * ZOOM);
  const needW = even(GLASS_W * ZOOM);
  const scale = Math.max(needW / width, needH / height);
  if (scale > MAX_UPSCALE) return null;
  const scaleW = even(width * scale);
  const scaleH = even(height * scale);
  const h = needH;

  // Faces big enough to be somebody, and the box around all of them.
  const faces = look.faces.filter(([, , , fh]) => fh! >= 0.045);
  const around = (boxes: number[][]) =>
    boxes.length
      ? {
          l: Math.min(...boxes.map((b) => b[0]!)) * scaleW,
          t: Math.min(...boxes.map((b) => b[1]!)) * scaleH,
          r: Math.max(...boxes.map((b) => b[0]! + b[2]!)) * scaleW,
          b: Math.max(...boxes.map((b) => b[1]! + b[3]!)) * scaleH,
        }
      : null;
  const face = around(faces);
  const eye = face ?? around(look.salient);
  const cx = eye ? (eye.l + eye.r) / 2 : scaleW / 2;
  const cy = eye ? (eye.t + eye.b) / 2 : scaleH * 0.45;

  const place = (w: number) => {
    const x = Math.round(clamp(cx - w / 2, 0, scaleW - w));
    const y = Math.round(clamp(cy - h * (face ? 0.4 : 0.48), 0, scaleH - h));
    return { x, y };
  };
  // Where a face is safe: inside what is on the glass throughout, and clear of
  // the edges that fade to black (the foot fades the most).
  const safe = (w: number, x: number, y: number) => {
    if (!face) return true;
    const left = w - GLASS_W + 40;
    const right = GLASS_W - 40;
    // The window's own top, inside the fade at its head and above the one at its foot.
    const edge = (h - frame) / 2;
    const top = edge + frame * 0.05;
    const bottom = edge + frame * 0.82;
    return face.l - x >= left && face.r - x <= right && face.t - y >= top && face.b - y <= bottom;
  };

  const wide = Math.min(even(scaleW), MAX_W);
  if (wide - GLASS_W >= 110) {
    const at = place(wide);
    if (safe(wide, at.x, at.y)) {
      const motion = turn % 2 ? "drift-right" : "drift-left";
      return { w: wide, h, frame, motion, scaleW, scaleH, ...at };
    }
  }
  const at = place(needW);
  if (!safe(needW, at.x, at.y)) return null;
  return { w: needW, h, frame, motion: "push", scaleW, scaleH, ...at };
}

// ---- preparing ----

export type Deps = {
  dir: string;
  feeds: Feed[];
  /** Puts a prepared file on the mirror and says where the screen finds it. */
  upload: (path: string) => Promise<string>;
  /** Told the file names still wanted, after a new reel is stored. */
  prune?: (keep: string[]) => Promise<void>;
  fetch?: typeof fetch;
  look?: (path: string) => Promise<Look>;
  now?: () => number;
  log?: (line: string) => void;
};

/** The picture reader, built once from the script beside this file. */
export function visionLook(dir: string): (path: string) => Promise<Look> {
  const script = join(import.meta.dir, "../scripts/look.swift");
  const hash = createHash("sha256").update(readFileSync(script)).digest("hex").slice(0, 10);
  const binary = join(dir, `look-${hash}`);
  let built: Promise<unknown> | null = null;
  return async (path) => {
    if (!existsSync(binary)) {
      built ??= run("/usr/bin/swiftc", ["-O", script, "-o", binary], { timeout: 180_000 });
      await built;
    }
    const { stdout } = await run(binary, [path], { timeout: 30_000 });
    return JSON.parse(stdout) as Look;
  };
}

const AGENT = { "User-Agent": "mirror-newsreel/1.0" };

export function reelPath(dir: string): string {
  return join(dir, "newsreel.json");
}

export function readReel(dir: string): Reel | null {
  try {
    const reel = JSON.parse(readFileSync(reelPath(dir), "utf8")) as Reel;
    return Array.isArray(reel.stories) && reel.stories.length ? reel : null;
  } catch {
    return null;
  }
}

/** Whole or not at all: a reader never sees half a file. */
export function writeAtomic(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 1));
  renameSync(temp, path);
}

async function gather(deps: Deps, now: number): Promise<Candidate[]> {
  const get = deps.fetch ?? fetch;
  const feeds = await Promise.all(
    deps.feeds.map(async (feed) => {
      try {
        const response = await get(feed.url, {
          headers: AGENT,
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return parseFeed(await response.text(), feed.name, now);
      } catch (error) {
        deps.log?.(`feed failed: ${feed.name}: ${String(error).slice(0, 120)}`);
        return [];
      }
    }),
  );
  // The top of every feed before the second of any: each editor's lead counts.
  const out: Candidate[] = [];
  for (let i = 0; i < Math.max(0, ...feeds.map((f) => f.length)); i += 1) {
    for (const feed of feeds) {
      const next = feed[i];
      if (next && !out.some((c) => c.link === next.link || duplicate(c.title, next.title)))
        out.push(next);
    }
  }
  return out;
}

export type Prepared =
  | { ok: true; reel: Reel; ms: number }
  | { ok: false; why: string; ms: number };

export async function prepareReel(deps: Deps): Promise<Prepared> {
  const started = performance.now();
  const spent = () => Math.round(performance.now() - started);
  const now = deps.now?.() ?? Date.now();
  mkdirSync(deps.dir, { recursive: true });
  const work = join(deps.dir, "work");
  mkdirSync(work, { recursive: true });
  const get = deps.fetch ?? fetch;
  const look = deps.look ?? visionLook(deps.dir);
  const stories: Story[] = [];
  let failures = 0;
  try {
    for (const candidate of await gather(deps, now)) {
      if (stories.length >= POOL) break;
      // Enough uploads in a row failing means the mirror is not there.
      if (failures >= 4) break;
      const key = keyOf(candidate.link);
      const raw = join(work, `${key}.src`);
      const cut = join(work, `${key}.jpg`);
      try {
        const response = await get(candidate.image, {
          headers: AGENT,
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) continue;
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length < 20_000 || bytes.length > 12_000_000) continue;
        writeFileSync(raw, bytes);
        const crop = fit(await look(raw), stories.length);
        if (!crop || measuredTreatment(raw) === "chart") continue;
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
            `scale=${crop.scaleW}:${crop.scaleH}:flags=lanczos,crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`,
            "-q:v",
            "4",
            cut,
          ],
          { timeout: 30_000 },
        );
        let image: string;
        try {
          image = await deps.upload(cut);
          failures = 0;
        } catch (error) {
          failures += 1;
          deps.log?.(`upload failed: ${String(error).slice(0, 120)}`);
          continue;
        }
        const { w, h, frame, motion } = crop;
        stories.push({ ...candidate, key, image, w, h, frame, motion });
      } catch (error) {
        deps.log?.(
          `story skipped: ${candidate.title.slice(0, 40)}: ${String(error).slice(0, 120)}`,
        );
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (stories.length < ENOUGH) {
    return { ok: false, why: `only ${stories.length} stories with a good picture`, ms: spent() };
  }
  const reel = { preparedAtMs: now, stories };
  const before = readReel(deps.dir)?.stories ?? [];
  writeAtomic(reelPath(deps.dir), reel);
  // Only once the new set is in place: its pictures and the last set's stay.
  if (deps.prune) {
    const names = [...stories, ...before].map((s) => s.image.slice(s.image.lastIndexOf("/") + 1));
    try {
      await deps.prune([...new Set(names)]);
    } catch (error) {
      deps.log?.(`old pictures not removed: ${String(error).slice(0, 120)}`);
    }
  }
  return { ok: true, reel, ms: spent() };
}

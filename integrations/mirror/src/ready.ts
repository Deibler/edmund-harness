/**
 * Screens that are ready before anyone asks, shown by name.
 *
 * `showReadyScreen` reads a file and writes one row: no network and no model,
 * so it is safe to call in the middle of answering. Preparing runs apart from
 * it, about once an hour, started by the mirror runtime.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../../src/config/config.ts";
import { log } from "../../../src/util/log.ts";
import { writeJsonState } from "../../../src/util/state-file.ts";
import { mirrorConfig } from "../config.ts";
import { AHEAD, aheadAbout, aheadPictures, isAhead, showAhead } from "./ahead.ts";
import { keepNewsreelAssets, publishMirrorAsset } from "./assets.ts";
import {
  DEFAULT_FEEDS,
  type Prepared,
  type Reel,
  type Story,
  prepareReel,
  readReel,
  sameSubject,
} from "./reel.ts";
import { MirrorStore } from "./store.ts";
import { placeOf, putSky, readForecast, skyAt, startWeather } from "./weather.ts";

export const READY_ID = "ready:newsreel";
const ON_A_REEL = 6;
const SECONDS_EACH = 7;
/** New stories fewer than this, and the reel is filled with ones already seen. */
const ENOUGH_NEW = 3;
const EVERY_MS = 60 * 60_000;
const RETRY_MS = 10 * 60_000;
/** Older than this, the screen says when the reel was made. */
const STALE_MS = 150 * 60_000;

export const readyDir = (config: Config) => join(config.paths.data_dir, "mirror", "ready");

export function readyScreens(): { name: string; about: string }[] {
  return [
    {
      name: "newsreel",
      about:
        "Today's top stories in pictures with headlines, about 45 seconds, then it leaves by itself.",
    },
    {
      name: "weather",
      about:
        "The weather now and what is coming, as a picture of the sky, about 20 seconds, then it leaves by itself.",
    },
    ...AHEAD.map((name) => ({ name, about: aheadAbout[name] })),
  ];
}

type Shown = { day: string; keys: string[] };

const dayOf = (ms: number) => new Date(ms).toLocaleDateString("en-CA");
const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

export function ago(from: number, now: number): string {
  const minutes = Math.max(1, Math.round((now - from) / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} hr ago` : "yesterday";
}

function shownToday(dir: string, now: number): Set<string> {
  try {
    const shown = JSON.parse(readFileSync(join(dir, "shown.json"), "utf8")) as Shown;
    return new Set(shown.day === dayOf(now) ? shown.keys : []);
  } catch {
    return new Set();
  }
}

/** Unseen first and one story to a subject; seen ones only if there is little new. */
export function pick(stories: Story[], seen: Set<string>): { stories: Story[]; repeats: boolean } {
  const chosen: Story[] = [];
  const add = (from: Story[], strict: boolean, limit: number) => {
    for (const story of from) {
      if (chosen.length >= limit) return;
      if (chosen.includes(story)) continue;
      if (strict && chosen.some((c) => sameSubject(c.title, story.title))) continue;
      chosen.push(story);
    }
  };
  const fresh = stories.filter((s) => !seen.has(s.key));
  add(fresh, true, ON_A_REEL);
  add(fresh, false, 5);
  if (chosen.length >= ENOUGH_NEW) return { stories: chosen, repeats: false };
  const old = stories.filter((s) => seen.has(s.key));
  add(old, true, ON_A_REEL);
  add(old, false, 5);
  return { stories: chosen, repeats: true };
}

const listeners = new Set<() => void>();

export type ShowResult =
  | { ok: true; name: string; onGlass: string; seconds: number }
  | { ok: false; name: string; onGlass: ""; say: string };

export function showReadyScreen(
  deps: { store: MirrorStore; config: Config; now?: number },
  name: string,
): ShowResult {
  const no = (say: string): ShowResult => ({ ok: false, name, onGlass: "", say });
  if (name === "weather") return showWeather(deps);
  if (isAhead(name)) {
    const out = showAhead(deps, name);
    if (!out.ok) return { ok: false, name, onGlass: "", say: out.say };
    for (const listener of listeners) listener();
    return { name, ...out };
  }
  if (name !== "newsreel") return no(`There is no ready screen called ${name}.`);
  const dir = readyDir(deps.config);
  const reel: Reel | null = readReel(dir);
  if (!reel) return no("The newsreel isn't ready yet.");
  const now = deps.now ?? Date.now();
  const seen = shownToday(dir, now);
  const { stories, repeats } = pick(reel.stories, seen);
  const seconds = stories.length * SECONDS_EACH;
  const stale = now - reel.preparedAtMs > STALE_MS;

  deps.store.upsertContent(
    {
      id: READY_ID,
      component: "story_list",
      presentation: "page",
      zone: "middle_center",
      lifespan: "ephemeral",
      priority: 60,
      // The screen ends the reel itself; this clears it if the screen did not.
      expiresAtMs: now + (seconds + 4) * 1_000,
      props: {
        // What a screen that does not know the reel draws.
        stories: stories.map((s) => ({
          headline: s.title,
          source: s.source,
          age: ago(s.publishedAtMs, now),
          image: s.image,
        })),
        reel: {
          preparedAtMs: reel.preparedAtMs,
          shownAtMs: now,
          secondsEach: SECONDS_EACH,
          stale,
          stories: stories.map((s) => ({
            headline: s.title,
            source: s.source,
            publishedAtMs: s.publishedAtMs,
            image: s.image,
            w: s.w,
            h: s.h,
            frame: s.frame,
            motion: s.motion,
          })),
        },
      },
    } as never,
    "ready.show",
  );
  for (const listener of listeners) listener();

  mkdirSync(dir, { recursive: true });
  writeJsonState(join(dir, "shown.json"), {
    day: dayOf(now),
    keys: [...new Set([...seen, ...stories.map((s) => s.key)])],
  } satisfies Shown);

  const notes = [
    stale ? `it is from ${clock(reel.preparedAtMs)}, the feeds have not answered since` : "",
    repeats ? "little new since they last watched, so some are repeats" : "",
  ].filter(Boolean);
  const lines = stories.map(
    (s, i) => `${i + 1}) ${s.title} (${s.source}, ${ago(s.publishedAtMs, now)})`,
  );
  return {
    ok: true,
    name,
    seconds,
    onGlass: `Newsreel on the glass, ${stories.length} stories, ${seconds} seconds${notes.length ? ` (${notes.join("; ")})` : ""}: ${lines.join(" ")}`,
  };
}

function showWeather(deps: { store: MirrorStore; config: Config; now?: number }): ShowResult {
  const mirror = mirrorConfig(deps.config);
  const now = deps.now ?? Date.now();
  const forecast = readForecast(readyDir(deps.config));
  const sky = skyAt(forecast, placeOf(mirror.weather_place), {
    now,
    window: mirror.weather_window,
    size: "full",
  });
  if (!sky || !forecast)
    return { ok: false, name: "weather", onGlass: "", say: "I don't have a forecast right now." };
  putSky(deps.store, sky, now);
  for (const listener of listeners) listener();
  const hours = forecast.hours
    .filter((h) => Date.parse(h.at) > now)
    .filter((_, i) => i % 3 === 2)
    .slice(0, 6)
    .map((h) => `${h.at.slice(11, 13)}:00 ${h.temp}° ${h.sky}`);
  const age = sky.stale ? ` (forecast from ${clock(sky.fetchedAtMs)})` : "";
  return {
    ok: true,
    name: "weather",
    seconds: sky.seconds,
    onGlass: `Weather on the glass, ${sky.seconds} seconds${age}: ${sky.temp}, ${sky.line}. ${sky.second}. Later: ${hours.join("; ")}.`,
  };
}

export async function prepareNewsreel(
  config: Config,
  from: Partial<Parameters<typeof prepareReel>[0]> = {},
): Promise<Prepared> {
  const mirror = mirrorConfig(config);
  // A mirror that cannot remove old pictures is not sent any: they would pile up.
  try {
    await keepNewsreelAssets(config);
  } catch (error) {
    return { ok: false, why: `${String(error).slice(0, 120)}; update the mirror first`, ms: 0 };
  }
  return prepareReel({
    dir: readyDir(config),
    feeds: mirror.news_feeds.length ? mirror.news_feeds : DEFAULT_FEEDS,
    upload: async (path) => (await publishMirrorAsset(path, config, "newsreel")).url,
    prune: (keep) => keepNewsreelAssets(config, [...keep, ...aheadPictures(readyDir(config))]),
    log: (line) => log.warn("mirror", `newsreel: ${line}`),
    ...from,
  });
}

/**
 * Keeps the reel fresh while the mirror runs, and sends what is shown at once
 * instead of on the next look at the outbox.
 */
export function startReadyScreens(
  config: Config,
  {
    flush,
    prepare = prepareNewsreel,
  }: { flush: () => void; prepare?: (c: Config) => Promise<Prepared> },
): { stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const again = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => void cycle(), ms);
    timer.unref?.();
  };
  const cycle = async () => {
    let ok = false;
    try {
      const out = await prepare(config);
      ok = out.ok;
      if (out.ok)
        log.info("mirror", `newsreel ready: ${out.reel.stories.length} stories in ${out.ms} ms`);
      else log.warn("mirror", `newsreel not renewed (${out.why}); keeping the last one`);
    } catch (error) {
      log.warn("mirror", `newsreel failed: ${String(error).slice(0, 200)}`);
    }
    again(ok ? EVERY_MS : RETRY_MS);
  };
  listeners.add(flush);
  // After the bridge has had a moment to connect.
  again(8_000);
  const mirror = mirrorConfig(config);
  const place = placeOf(mirror.weather_place);
  const weather = place
    ? startWeather({
        dir: readyDir(config),
        place,
        window: mirror.weather_window,
        store: () => new MirrorStore(config.paths.data_dir),
        flush,
        log: (line) => log.warn("mirror", `weather: ${line}`),
      })
    : null;
  return {
    stop: () => {
      stopped = true;
      listeners.delete(flush);
      weather?.stop();
      if (timer) clearTimeout(timer);
    },
  };
}

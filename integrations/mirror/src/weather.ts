/**
 * The weather, made before anyone asks: an hourly forecast from
 * api.weather.gov, kept on disk, and turned into one scene and a few words at
 * the moment it is shown. No model is involved.
 *
 * The place comes from `[mirror] weather_place` and is rounded to two decimals
 * before it is used for anything. It is never written to disk or to the glass.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./reel.ts";
import type { MirrorStore } from "./store.ts";

export const WEATHER_ID = "ready:weather";
export const REST_ID = "ready:weather-rest";
export const SECONDS_SHOWN = 20;
/** Older than this, the screen says when the forecast was fetched. */
export const STALE_MS = 90 * 60_000;
/** Older than this there is no forecast: the glass keeps the clock. */
const DEAD_MS = 12 * 3_600_000;
const FETCH_MS = 30 * 60_000;
const LOOK_MS = 5 * 60_000;
/** The resting card outlives a few missed renewals, not a stopped Mac. */
const REST_TTL = 90 * 60_000;

export type Place = { lat: number; lon: number };
export type Hour = { at: string; temp: number; sky: string; wind: number; pop: number };
export type Forecast = { fetchedAtMs: number; hours: Hour[] };
export type Kind =
  | "sun"
  | "moon"
  | "cloud"
  | "fog"
  | "rain-light"
  | "rain-steady"
  | "rain-heavy"
  | "snow";
export type Side = "left" | "right";
export type Sky = {
  kind: Kind;
  size: "full" | "rest";
  temp: string;
  line: string;
  second: string;
  window: Side;
  /** Under cloud: set when it is only partly so. */
  cover?: "part";
  /** Today's, so the screen can put the sunlight out on time by itself. */
  sunriseMs: number;
  sunsetMs: number;
  fetchedAtMs: number;
  stale: boolean;
  shownAtMs: number;
  seconds: number;
};

/** "lat, lon", rounded to about a kilometre. Anything else is no place at all. */
export function placeOf(setting: string): Place | null {
  const found = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(setting);
  if (!found) return null;
  const lat = Math.round(Number(found[1]) * 100) / 100;
  const lon = Math.round(Number(found[2]) * 100) / 100;
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

type Get = (url: string, init: RequestInit) => Promise<Response>;

export async function fetchForecast(
  place: Place,
  { get = fetch as Get, now = Date.now() }: { get?: Get; now?: number } = {},
): Promise<Forecast> {
  const ask = async (url: string) => {
    const response = await get(url, {
      headers: { "User-Agent": "smart-mirror", Accept: "application/geo+json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`forecast: HTTP ${response.status}`);
    return (await response.json()) as { properties?: Record<string, unknown> };
  };
  const point = await ask(
    `https://api.weather.gov/points/${place.lat.toFixed(2)},${place.lon.toFixed(2)}`,
  );
  const url = point.properties?.forecastHourly;
  if (typeof url !== "string" || !url.startsWith("https://api.weather.gov/"))
    throw new Error("forecast: no hourly address");
  const periods = (await ask(url)).properties?.periods;
  if (!Array.isArray(periods)) throw new Error("forecast: no hours");
  const hours: Hour[] = [];
  for (const p of periods.slice(0, 48) as Record<string, unknown>[]) {
    const pop = (p.probabilityOfPrecipitation as { value?: unknown } | undefined)?.value;
    if (typeof p.startTime !== "string" || typeof p.temperature !== "number") continue;
    hours.push({
      at: p.startTime,
      temp: Math.round(p.temperature),
      sky: String(p.shortForecast ?? "").slice(0, 80),
      // "10 to 15 mph": the stronger figure.
      wind: Math.max(0, ...(String(p.windSpeed ?? "").match(/\d+/g) ?? []).map(Number)),
      pop: typeof pop === "number" ? pop : 0,
    });
  }
  if (hours.length < 6) throw new Error("forecast: too few hours");
  return { fetchedAtMs: now, hours };
}

/** Sunrise and sunset of the local day around `ms`, by the sunrise equation. */
export function sunTimes(place: Place, ms: number): { riseMs: number; setMs: number } {
  const rad = Math.PI / 180;
  const n = Math.round(ms / 86_400_000 + 2_440_587.5 - 2_451_545 + place.lon / 360);
  const noon = n - place.lon / 360;
  const M = (357.5291 + 0.98560028 * noon) % 360;
  const C =
    1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const L = (M + C + 282.9372) % 360;
  const transit = 2_451_545 + noon + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * L * rad);
  const sinD = Math.sin(L * rad) * Math.sin(23.4397 * rad);
  const cosH =
    (Math.sin(-0.833 * rad) - Math.sin(place.lat * rad) * sinD) /
    (Math.cos(place.lat * rad) * Math.sqrt(1 - sinD * sinD));
  const half = Math.acos(Math.max(-1, Math.min(1, cosH))) / rad / 360;
  const unix = (julian: number) => Math.round((julian - 2_440_587.5) * 86_400_000);
  return { riseMs: unix(transit - half), setMs: unix(transit + half) };
}

const WORDS = [
  "midnight",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "noon",
];
/** The hour as said aloud, in the place's own time. */
export function hourWord(at: string): string {
  const h = Number(at.slice(11, 13));
  return h === 0 || h === 12 ? WORDS[h]! : WORDS[h % 12]!;
}

const FALLING = /snow|flurr|sleet|blizzard|wintry|rain|shower|drizzle|thunder|freezing/i;
export function wet(hour: Hour): "rain" | "snow" | null {
  // A slim chance is not weather: the glass does not rain on it.
  if (!FALLING.test(hour.sky) || (hour.pop > 0 && hour.pop < 30)) return null;
  return /snow|flurr|blizzard/i.test(hour.sky) && !/rain/i.test(hour.sky) ? "snow" : "rain";
}

export function kindOf(hour: Hour, daylight: boolean): Kind {
  const falling = wet(hour);
  if (falling === "snow") return "snow";
  if (falling === "rain") {
    if (/heavy|thunder/i.test(hour.sky)) return "rain-heavy";
    if (/light|drizzle|slight|sprinkle/i.test(hour.sky) || (hour.pop > 0 && hour.pop < 50))
      return "rain-light";
    return "rain-steady";
  }
  if (/fog|mist|haze|smoke/i.test(hour.sky)) return "fog";
  // Anything with cloud in it shows no sunlight.
  if (/cloudy|overcast|partly sunny/i.test(hour.sky)) return "cloud";
  if (/sunny|clear/i.test(hour.sky) || FALLING.test(hour.sky)) return daylight ? "sun" : "moon";
  return "cloud";
}

const sentence = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1).toLowerCase() : s);

/** The one line, and the smaller one under it, from the hour in hand onward. */
export function words(hours: Hour[], daylight: boolean): { line: string; second: string } {
  const [now, ...later] = hours as [Hour, ...Hour[]];
  const soon = later.slice(0, 18);
  const low = Math.min(...soon.map((h) => h.temp));
  const high = soon.reduce((a, b) => (b.temp > a.temp ? b : a), soon[0] ?? now);
  const range = () => {
    if (!daylight)
      return low < now.temp ? `Down to ${low}° by morning` : `Up to ${high.temp}° tomorrow`;
    const today = soon.filter((h) => h.at.slice(0, 10) === now.at.slice(0, 10));
    const top = today.reduce((a, b) => (b.temp > a.temp ? b : a), now);
    return top.temp >= now.temp + 2
      ? `${top.temp}° at ${hourWord(top.at)}, ${low}° by morning`
      : `Down to ${low}° by morning`;
  };
  const falling = wet(now);
  if (falling) {
    const noun = falling === "snow" ? "Snow" : "Rain";
    const stop = soon.find((h) => !wet(h));
    if (!stop) return { line: `${noun} ${daylight ? "all day" : "all night"}`, second: range() };
    return { line: `${noun} until ${hourWord(stop.at)}`, second: `Then ${stop.sky.toLowerCase()}` };
  }
  const coming = later.slice(0, 12).find((h) => wet(h));
  if (coming) {
    const noun = wet(coming) === "snow" ? "Snow" : "Rain";
    return { line: `${noun} from ${hourWord(coming.at)}`, second: range() };
  }
  let line = sentence(now.sky) || "Weather";
  if (/^(sunny|clear)$/i.test(now.sky)) {
    line = daylight ? "Sunny" : "Clear tonight";
    if (now.wind >= 20) line += daylight ? " and windy" : ", windy";
    else if (now.wind >= 12 && daylight) line += " and breezy";
  }
  return { line, second: range() };
}

/** What the glass would show now, or null when there is no forecast to show. */
export function skyAt(
  forecast: Forecast | null,
  place: Place | null,
  { now, window, size }: { now: number; window: Side; size: Sky["size"] },
): Sky | null {
  if (!forecast || !place || now - forecast.fetchedAtMs > DEAD_MS) return null;
  const from = forecast.hours.findIndex((h) => {
    const start = Date.parse(h.at);
    return now >= start && now < start + 3_600_000;
  });
  if (from < 0) return null;
  const hours = forecast.hours.slice(from);
  const { riseMs, setMs } = sunTimes(place, now);
  const daylight = now >= riseMs && now < setMs;
  const kind = kindOf(hours[0]!, daylight);
  return {
    kind,
    size,
    temp: `${hours[0]!.temp}°`,
    ...words(hours, daylight),
    window,
    // The hourly forecast gives words, not a figure: two amounts of cloud.
    ...(kind === "cloud" && /partly/i.test(hours[0]!.sky) ? { cover: "part" as const } : {}),
    sunriseMs: riseMs,
    sunsetMs: setMs,
    fetchedAtMs: forecast.fetchedAtMs,
    stale: now - forecast.fetchedAtMs > STALE_MS,
    shownAtMs: now,
    seconds: SECONDS_SHOWN,
  };
}

const file = (dir: string) => join(dir, "weather.json");

export function readForecast(dir: string): Forecast | null {
  try {
    const found = JSON.parse(readFileSync(file(dir), "utf8")) as Forecast;
    return Number.isFinite(found.fetchedAtMs) && Array.isArray(found.hours) ? found : null;
  } catch {
    return null;
  }
}

export function saveForecast(dir: string, forecast: Forecast): void {
  mkdirSync(dir, { recursive: true });
  writeAtomic(file(dir), forecast);
}

export function putSky(store: MirrorStore, sky: Sky, now: number): void {
  const full = sky.size === "full";
  store.upsertContent(
    {
      id: full ? WEATHER_ID : REST_ID,
      component: "weather",
      presentation: full ? "page" : "widget",
      zone: full ? "middle_center" : "lower_third",
      // The glass treats anything ephemeral as asked for; the resting one was not.
      lifespan: full ? "ephemeral" : "session",
      priority: full ? 60 : 5,
      expiresAtMs: now + (full ? (sky.seconds + 3) * 1_000 : REST_TTL),
      // A screen that does not know `sky` draws these as its ordinary card.
      props: {
        location: "Outside",
        temperature: sky.temp,
        condition: sky.line,
        detail: sky.second,
        sky,
      },
    } as never,
    "ready.weather",
  );
}

const said = (s: Sky) => [s.kind, s.temp, s.line, s.second, s.window, s.stale, s.cover].join("|");

/**
 * Brings the resting card up to date. It is written only when what it says has
 * changed or it is about to run out. True when something was sent.
 */
export function rest(store: MirrorStore, sky: Sky | null, now: number): boolean {
  const had = store.getContent(REST_ID) as
    | (ReturnType<MirrorStore["getContent"]> & { props: { sky?: Sky } })
    | null;
  if (!sky) return had ? store.removeContent(REST_ID, "ready.weather") : false;
  const before = had?.props.sky;
  if (before && said(before) === said(sky) && (had!.expiresAtMs ?? 0) - now > REST_TTL / 3)
    return false;
  putSky(store, sky, now);
  return true;
}

export function startWeather({
  dir,
  place,
  window,
  store,
  flush,
  log,
  get,
}: {
  dir: string;
  place: Place;
  window: Side;
  store: () => MirrorStore;
  flush: () => void;
  log: (line: string) => void;
  get?: Get;
}): { stop: () => void } {
  let stopped = false;
  let tried = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cycle = async () => {
    const before = Date.now();
    if (!readForecast(dir) || before - tried >= FETCH_MS - 1_000) {
      tried = before;
      try {
        saveForecast(dir, await fetchForecast(place, get ? { get } : {}));
      } catch (error) {
        // The address in the error would name the place.
        log(
          `forecast not renewed (${String((error as Error).message)
            .split(" http")[0]
            ?.slice(0, 80)})`,
        );
      }
    }
    if (stopped) return;
    const now = Date.now();
    const open = store();
    try {
      if (rest(open, skyAt(readForecast(dir), place, { now, window, size: "rest" }), now)) flush();
    } catch (error) {
      log(`resting weather failed: ${String(error).slice(0, 120)}`);
    } finally {
      open.close();
    }
    timer = setTimeout(() => void cycle(), LOOK_MS);
    timer.unref?.();
  };
  // After the bridge has had a moment to connect.
  timer = setTimeout(() => void cycle(), 6_000);
  timer.unref?.();
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

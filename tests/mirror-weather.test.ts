import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import {
  type Forecast,
  type Hour,
  REST_ID,
  WEATHER_ID,
  fetchForecast,
  kindOf,
  placeOf,
  putSky,
  readForecast,
  rest,
  saveForecast,
  skyAt,
  sunTimes,
  words,
} from "../integrations/mirror/src/weather.ts";

// Nowhere in particular: halfway to the pole, on the 90th meridian.
const PLACE = { lat: 45, lon: -90 };
const NOON = Date.parse("2026-12-30T12:10:00-06:00");

const hour = (h: number, temp: number, sky = "Sunny", pop = 0, wind = 5): Hour => ({
  at: `2026-12-${h < 24 ? "30" : "31"}T${String(h % 24).padStart(2, "0")}:00:00-06:00`,
  temp,
  sky,
  pop,
  wind,
});
const day = (sky: (h: number) => string, pop = 0): Hour[] =>
  Array.from({ length: 36 }, (_, i) => i + 12).map((h) =>
    hour(h, h <= 16 ? 30 + h - 4 : 58 - h, sky(h), sky(h) === "Sunny" ? 0 : pop),
  );
const forecast = (hours = day(() => "Sunny"), at = NOON): Forecast => ({ fetchedAtMs: at, hours });

let dir: string;
let store: MirrorStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "weather-"));
  store = new MirrorStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("place", () => {
  test("is rounded to two decimals, and nonsense is no place", () => {
    expect(placeOf("45.123456, -90.987654")).toEqual({ lat: 45.12, lon: -90.99 });
    for (const bad of ["", "home", "40", "140, 10", "40; -75"]) expect(placeOf(bad)).toBeNull();
  });

  test("only the rounded place leaves, and only for api.weather.gov", async () => {
    const asked: string[] = [];
    const get = async (url: string) => {
      asked.push(url);
      return Response.json(
        url.includes("/points/")
          ? {
              properties: {
                forecastHourly: "https://api.weather.gov/gridpoints/X/1,2/forecast/hourly",
              },
            }
          : {
              properties: {
                periods: Array.from({ length: 8 }, (_, i) => ({
                  startTime: `2026-12-30T1${i}:00:00-06:00`,
                  temperature: 30 + i,
                  shortForecast: "Sunny",
                  windSpeed: "10 to 15 mph",
                  probabilityOfPrecipitation: { value: null },
                })),
              },
            },
      );
    };
    const got = await fetchForecast(placeOf("45.123456,-90.987654")!, { get, now: NOON });
    expect(asked[0]).toBe("https://api.weather.gov/points/45.12,-90.99");
    expect(got.hours[0]).toMatchObject({ temp: 30, wind: 15, pop: 0 });
    await expect(
      fetchForecast(PLACE, { get: async () => new Response("no", { status: 503 }) }),
    ).rejects.toThrow("503");
  });
});

describe("sun", () => {
  test("rises and sets within a few minutes of the almanac", () => {
    const { riseMs, setMs } = sunTimes(PLACE, NOON);
    // By hand for 45N 90W on 30 December: about 7:38 and 4:27 local.
    expect(Math.abs(riseMs - Date.parse("2026-12-30T07:38:00-06:00"))).toBeLessThan(4 * 60_000);
    expect(Math.abs(setMs - Date.parse("2026-12-30T16:27:00-06:00"))).toBeLessThan(4 * 60_000);
  });

  test("sunlight goes at sunset and the moon takes over", () => {
    const at = (time: string) =>
      skyAt(forecast(undefined, Date.parse(time)), PLACE, {
        now: Date.parse(time),
        window: "left",
        size: "full",
      })?.kind;
    expect(at("2026-12-30T16:20:00-06:00")).toBe("sun");
    expect(at("2026-12-30T17:10:00-06:00")).toBe("moon");
  });

  test("no cloudy wording gets sunlight", () => {
    for (const sky of ["Partly Sunny", "Partly Cloudy", "Mostly Cloudy", "Cloudy", "Overcast"])
      expect(kindOf(hour(12, 40, sky), true)).toBe("cloud");
    for (const sky of ["Sunny", "Mostly Sunny", "Clear"])
      expect(kindOf(hour(12, 40, sky), true)).toBe("sun");
    expect(kindOf(hour(12, 40, "Patchy Fog"), true)).toBe("fog");
  });
});

describe("words and strength", () => {
  test("partly cloudy says it has less cloud, and keeps saying so through the schema", () => {
    const under = (text: string) =>
      skyAt(forecast(day(() => text)), PLACE, { now: NOON, window: "left", size: "full" })!;
    for (const text of ["Partly Cloudy", "Partly Sunny"]) expect(under(text).cover).toBe("part");
    for (const text of ["Mostly Cloudy", "Cloudy", "Sunny"])
      expect(under(text).cover).toBeUndefined();
    putSky(store, under("Partly Cloudy"), NOON);
    expect(store.getContent(WEATHER_ID)).toMatchObject({ props: { sky: { cover: "part" } } });
  });

  test("rain says when it stops, and how hard it is", () => {
    const hours = day((h) => (h < 16 ? "Rain" : "Cloudy"), 80);
    expect(words(hours, true)).toEqual({ line: "Rain until four", second: "Then cloudy" });
    expect(kindOf(hour(12, 40, "Light Rain", 80), true)).toBe("rain-light");
    expect(kindOf(hour(12, 40, "Rain", 80), true)).toBe("rain-steady");
    expect(kindOf(hour(12, 40, "Heavy Rain", 90), true)).toBe("rain-heavy");
    expect(kindOf(hour(12, 40, "Heavy Snow", 90), true)).toBe("snow");
    // A slim chance does not rain on the glass.
    expect(kindOf(hour(12, 40, "Slight Chance Rain Showers", 20), true)).toBe("sun");
  });

  test("rain on the way, and a dry day", () => {
    expect(
      words(
        day((h) => (h >= 15 ? "Rain" : "Cloudy"), 80),
        true,
      ).line,
    ).toBe("Rain from three");
    const dry = day(() => "Sunny");
    dry[0]!.wind = 15;
    expect(words(dry, true)).toEqual({
      line: "Sunny and breezy",
      second: "42° at four, 28° by morning",
    });
  });
});

describe("on the glass", () => {
  test("no forecast, an old one, or one that has run out shows nothing", () => {
    const opts = { now: NOON, window: "left" as const, size: "rest" as const };
    expect(skyAt(null, PLACE, opts)).toBeNull();
    expect(skyAt(forecast(), null, opts)).toBeNull();
    expect(skyAt(forecast(undefined, NOON - 13 * 3_600_000), PLACE, opts)).toBeNull();
    expect(skyAt(forecast(), PLACE, { ...opts, now: NOON + 72 * 3_600_000 })).toBeNull();
    expect(skyAt(forecast(undefined, NOON - 2 * 3_600_000), PLACE, opts)?.stale).toBeTrue();
    expect(readForecast(dir)).toBeNull();
    saveForecast(dir, forecast());
    expect(readForecast(dir)?.hours).toHaveLength(36);
  });

  test("the card carries the sky through the schema and names no place", () => {
    const sky = skyAt(forecast(), PLACE, { now: NOON, window: "right", size: "full" })!;
    putSky(store, sky, NOON);
    const card = store.getContent(WEATHER_ID) as unknown as {
      presentation: string;
      props: Record<string, unknown>;
    };
    expect(card.presentation).toBe("page");
    expect(card.props).toMatchObject({ temperature: "38°", sky: { kind: "sun", window: "right" } });
    expect(JSON.stringify(card)).not.toMatch(/\b45\b|-90/);
  });

  test("the resting card is sent only when it changes, and removed with the forecast", () => {
    const sky = skyAt(forecast(), PLACE, { now: NOON, window: "left", size: "rest" })!;
    expect(rest(store, sky, NOON)).toBeTrue();
    expect(store.getContent(REST_ID)).toMatchObject({
      presentation: "widget",
      lifespan: "session",
    });
    expect(rest(store, { ...sky, shownAtMs: NOON + 1 }, NOON + 60_000)).toBeFalse();
    expect(rest(store, { ...sky, temp: "39°" }, NOON + 60_000)).toBeTrue();
    expect(rest(store, null, NOON)).toBeTrue();
    expect(store.getContent(REST_ID)).toBeNull();
  });
});

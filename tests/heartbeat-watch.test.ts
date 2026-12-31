/**
 * The watch outside the Mac, and the beats the daemon sends it.
 *
 * The Worker is run here with an in-memory Durable Object storage, a clock the
 * test moves, and a Twilio that records what it was asked to send. What is
 * held: one text when the beats stop, one when they come back, none while
 * they keep coming, and a text that did not go is tried again.
 */
import { describe, expect, test } from "bun:test";
import watchWorker, { RETRY_MS, Watch, type WatchEnv } from "../scripts/heartbeat-watch/worker.ts";
import { startHeartbeat } from "../src/alerts/heartbeat.ts";
import { inItsOwnTime } from "./helpers/clock.ts";

inItsOwnTime();

const MIN = 60_000;
const SECRET = "test-secret-0123456789";

function harness() {
  let now = 1_800_000_000_000;
  const data = new Map<string, unknown>();
  let alarmAt: number | null = null;
  const storage = {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: async (key: string, value: unknown) => void data.set(key, structuredClone(value)),
    delete: async (key: string) => data.delete(key),
    setAlarm: async (at: number) => {
      alarmAt = at;
    },
  };
  const texts: string[] = [];
  let twilioUp = true;
  const fetcher = async (url: string, init?: RequestInit) => {
    expect(url).toStartWith("https://api.twilio.com/2010-04-01/Accounts/AC0000/");
    if (!twilioUp) return new Response("down", { status: 503 });
    if (init?.method === "POST") texts.push(new URLSearchParams(String(init.body)).get("Body")!);
    return new Response("{}", { status: init?.method === "POST" ? 201 : 200 });
  };
  const env: WatchEnv = {
    WATCH: null as never,
    BEAT_SECRET: SECRET,
    TWILIO_ACCOUNT_SID: "AC0000",
    TWILIO_KEY_SID: "SK0000",
    TWILIO_KEY_SECRET: "key-secret",
    SMS_TO: "+15550100000",
    SMS_FROM: "+15550100001",
    NAME: "Probably",
    SILENT_MINUTES: "15",
  };
  const watch = new Watch({ storage }, env, { fetch: fetcher, now: () => now });
  env.WATCH = { idFromName: () => "id", get: () => watch };
  const call = (path: string, init: RequestInit = {}, secret = SECRET) =>
    watchWorker.fetch(
      new Request(`https://watch.example${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${secret}`, ...(init.headers ?? {}) },
      }),
      env,
    );
  return {
    texts,
    data,
    alarmAt: () => alarmAt,
    setTwilio: (up: boolean) => {
      twilioUp = up;
    },
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
    beat: () => call("/beat", { method: "POST", body: JSON.stringify({ pid: 42 }) }),
    alarm: () => watch.alarm(),
    call,
    /** Fire the alarm if the clock has reached it, as the runtime would. */
    async tick() {
      if (alarmAt !== null && now >= alarmAt) {
        alarmAt = null;
        await watch.alarm();
      }
    },
  };
}

describe("the watch outside the Mac", () => {
  test("beats keep it quiet; silence past the limit texts once; the next beat texts once more", async () => {
    const h = harness();
    expect((await h.beat()).status).toBe(204);
    expect(h.alarmAt()).toBe(h.now() + 15 * MIN);

    // Beats every five minutes: the alarm keeps moving and nobody is texted.
    for (let i = 0; i < 6; i++) {
      h.advance(5 * MIN);
      await h.tick();
      await h.beat();
    }
    expect(h.texts).toEqual([]);

    // The Mac hangs.
    for (let i = 0; i < 12; i++) {
      h.advance(5 * MIN);
      await h.tick();
    }
    expect(h.texts).toEqual([
      "Probably has not checked in for 15 minutes. The Mac may be hung, asleep or offline.",
    ]);

    await h.beat();
    expect(h.texts[1]).toBe("Probably is back, after 60 minutes quiet.");
    await h.beat();
    expect(h.texts).toHaveLength(2);
  });

  test("an alarm that fires before a later beat's deadline moves to it", async () => {
    const h = harness();
    await h.beat();
    h.advance(10 * MIN);
    await h.beat();
    h.advance(5 * MIN);
    // An alarm from before that beat fires anyway.
    await h.alarm();
    expect(h.texts).toEqual([]);
    expect(h.alarmAt()).toBe(h.now() + 10 * MIN);
  });

  test("an alarm delivered twice texts once", async () => {
    // Alarms are delivered at least once.
    const h = harness();
    await h.beat();
    h.advance(16 * MIN);
    await h.alarm();
    await h.alarm();
    expect(h.texts).toHaveLength(1);
  });

  test("a text that does not go is tried again", async () => {
    const h = harness();
    await h.beat();
    h.setTwilio(false);
    h.advance(15 * MIN);
    await h.tick();
    expect(h.texts).toEqual([]);
    expect(h.alarmAt()).toBe(h.now() + RETRY_MS);
    expect((h.data.get("lastText") as { ok: boolean }).ok).toBe(false);

    h.setTwilio(true);
    h.advance(RETRY_MS);
    await h.tick();
    expect(h.texts).toHaveLength(1);
  });

  test("a 'back' text that does not go is tried at the next beat", async () => {
    const h = harness();
    await h.beat();
    h.advance(20 * MIN);
    await h.tick();
    h.setTwilio(false);
    await h.beat();
    expect(h.texts).toHaveLength(1);
    h.setTwilio(true);
    h.advance(5 * MIN);
    await h.beat();
    expect(h.texts[1]).toBe("Probably is back, after 25 minutes quiet.");
  });

  test("nothing is armed until the first beat", async () => {
    const h = harness();
    h.advance(60 * MIN);
    await h.tick();
    expect(h.texts).toEqual([]);
  });

  test("without the secret it is not there at all", async () => {
    const h = harness();
    expect((await h.call("/beat", { method: "POST" }, "wrong")).status).toBe(404);
    expect((await h.call("/status", {}, "")).status).toBe(404);
    expect((await h.call("/other")).status).toBe(404);
    expect(h.data.size).toBe(0);
    const status = await (await h.call("/status")).json();
    expect(status).toMatchObject({ beat: null, silentSinceMs: null, silentMinutes: 15 });
  });
});

describe("the daemon's beats", () => {
  test("each beat is a signed POST; a run of failures is said once, and its end once", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    let up = false;
    const fetcher = async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return new Response(null, { status: up ? 204 : 502 });
    };
    const lines: string[] = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (s: string) => void lines.push(s);
    console.log = (s: string) => void lines.push(s);
    try {
      const hb = startHeartbeat({
        url: "https://watch.example/",
        secret: SECRET,
        everyMs: 3_600_000,
        fetcher,
      });
      await Bun.sleep(5);
      expect(await hb.beat()).toBe(false);
      expect(await hb.beat()).toBe(false);
      up = true;
      expect(await hb.beat()).toBe(true);
      expect(await hb.beat()).toBe(true);
      hb.stop();
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }
    expect(calls[0]).toEqual({ url: "https://watch.example/beat", auth: `Bearer ${SECRET}` });
    expect(lines.filter((l) => l.includes("did not reach the watch"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("reaching the watch again"))).toHaveLength(1);
  });
});

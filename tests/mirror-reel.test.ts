import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MirrorBridge } from "../integrations/mirror/src/bridge.ts";
import {
  READY_ID,
  pick,
  prepareNewsreel,
  readyDir,
  showReadyScreen,
  startReadyScreens,
} from "../integrations/mirror/src/ready.ts";
import {
  type Look,
  type Story,
  duplicate,
  fit,
  parseFeed,
  prepareReel,
  readReel,
  sameSubject,
} from "../integrations/mirror/src/reel.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import type { Config } from "../src/config/config.ts";
import { writeJsonState } from "../src/util/state-file.ts";
import { inNoTime, onItsOwnClock } from "./helpers/clock.ts";
import { hasFfmpeg, samplePhoto } from "./helpers/photo.ts";
import { until } from "./helpers/wait.ts";

const NOW = Date.parse("2026-03-04T15:00:00Z");
const root = mkdtempSync(join(tmpdir(), "reel-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const item = (
  title: string,
  extra = "",
  link = `https://news.example/${encodeURIComponent(title)}`,
  hours = 1,
) =>
  `<item><title>${title}</title><link>${link}</link><pubDate>${new Date(NOW - hours * 3_600_000).toUTCString()}</pubDate>
   <media:content url="https://img.example/${link.length}-${title.length}.jpg" width="1800"/>${extra}</item>`;
const feed = (...items: string[]) => `<rss><channel>${items.join("")}</channel></rss>`;

describe("what goes in a reel", () => {
  test("a headline is the publisher's own words, decoded and nothing else", () => {
    const [story] = parseFeed(
      feed(item("<![CDATA[Town&#8217;s bridge reopens &amp; traffic eases]]>")),
      "Paper",
      NOW,
    );
    expect(story!.title).toBe("Town’s bridge reopens & traffic eases");
  });

  test("leaves out opinion, shopping, stale, too long, pictureless and drawn", () => {
    const xml = feed(
      item("A column", "", "https://news.example/opinion/x"),
      item("Winter sale: save up to 40%"),
      item("Old bridge news", "", "https://news.example/old", 40),
      item("x".repeat(101)),
      "<item><title>No picture</title><link>https://news.example/n</link></item>",
      item("A drawn one", "<media:credit>Illustration by Someone</media:credit>"),
      item("Harbour opens after repairs"),
    );
    expect(parseFeed(xml, "Paper", NOW).map((s) => s.title)).toEqual([
      "Harbour opens after repairs",
    ]);
  });

  test("asks the BBC picture server for a picture the glass can use", () => {
    const xml = feed(
      `<item><title>Ferry returns</title><link>https://news.example/f</link><pubDate>${new Date(NOW).toUTCString()}</pubDate>
       <media:thumbnail width="240" url="https://ichef.bbci.co.uk/ace/standard/240/a/b.jpg"/></item>`,
    );
    expect(parseFeed(xml, "BBC", NOW)[0]!.image).toBe(
      "https://ichef.bbci.co.uk/ace/standard/1536/a/b.jpg",
    );
  });

  test("carries one story to a subject", () => {
    expect(sameSubject("Cuba’s army is short of fuel", "Some praise the Cuban government")).toBe(
      true,
    );
  });

  test("knows the same story told twice", () => {
    expect(
      duplicate("Harbour bridge closes after ship strike", "Ship strike closes harbour bridge"),
    ).toBe(true);
    expect(
      duplicate("Harbour bridge closes after ship strike", "Orchard harvest sets a record"),
    ).toBe(false);
  });
});

const look = (over: Partial<Look> = {}): Look => ({
  width: 1500,
  height: 1000,
  faces: [],
  salient: [],
  words: 0,
  ...over,
});

describe("how a picture fills the glass", () => {
  test("is never cut larger than it is shown, or blown up far", () => {
    const crop = fit(look(), 0)!;
    expect(crop.w).toBeLessThanOrEqual(1240);
    expect(crop.h).toBeGreaterThanOrEqual(crop.frame);
    expect(crop.scaleW / 1500).toBeLessThanOrEqual(1.22);
    expect(fit(look({ width: 700, height: 460 }), 0)).toBeNull();
  });

  test("keeps a face on the glass through the whole movement", () => {
    const face = [0.62, 0.2, 0.14, 0.25];
    const crop = fit(look({ faces: [face] }), 0)!;
    const left = face[0]! * crop.scaleW - crop.x;
    const right = (face[0]! + face[2]!) * crop.scaleW - crop.x;
    expect(left).toBeGreaterThanOrEqual(crop.w - 1080);
    expect(right).toBeLessThanOrEqual(1080);
  });

  test("refuses a picture whose faces cannot all be kept, a collage, a drawing, a title card", () => {
    expect(
      fit(
        look({
          faces: [
            [0.01, 0.3, 0.1, 0.2],
            [0.88, 0.3, 0.1, 0.2],
          ],
        }),
        0,
      ),
    ).toBeNull();
    for (const bad of [{ collage: true }, { drawn: true }, { words: 0.2 }])
      expect(fit(look(bad), 0)).toBeNull();
  });
});

const configAt = (name: string, port = 1) =>
  ({
    paths: { data_dir: join(root, name) },
    mirror: { enabled: true, host: "127.0.0.1", port, token: "test-token-0123456789" },
  }) as unknown as Config;

const TITLES = [
  "Harbour bridge reopens",
  "Orchard harvest sets record",
  "Library adds weekend hours",
  "Glacier survey finds retreat",
  "Orchestra names conductor",
  "Rail line electrified",
  "Museum returns bronze statue",
  "Ferry service resumes",
];
const story = (title: string, i: number): Story => ({
  title,
  key: `k${i}`,
  link: `https://news.example/${i}`,
  source: "Paper",
  publishedAtMs: NOW - 3_600_000,
  image: `http://127.0.0.1:8789/asset/${i}.jpg`,
  w: 1240,
  h: 1166,
  frame: 1100,
  motion: "drift-left",
});

const picture = await samplePhoto(join(root, "picture.jpg"), 1500, 1000);

describe("preparing", () => {
  const web = (titles: string[]) =>
    (async (url: string) =>
      url.endsWith(".jpg")
        ? new Response(readFileSync(picture))
        : new Response(feed(...titles.map((t) => item(t))))) as unknown as typeof fetch;
  const run = (
    dir: string,
    fetch: typeof globalThis.fetch,
    upload = async (path: string) => `/asset/${path.split("/").pop()}`,
  ) =>
    prepareReel({
      dir,
      fetch,
      upload,
      look: async () => look(),
      now: () => NOW,
      feeds: [{ name: "Paper", url: "https://news.example/rss" }],
    });

  test.skipIf(!hasFfmpeg)(
    "cuts, uploads and stores a whole reel; a failure keeps the last good one",
    async () => {
      const dir = join(root, "prepare");
      const good = await run(dir, web(TITLES));
      expect(good.ok).toBe(true);
      expect(readReel(dir)!.stories).toHaveLength(8);

      const dead = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
      expect((await run(dir, dead)).ok).toBe(false);
      const unreachable = await run(dir, web(TITLES), async () => {
        throw new Error("no mirror");
      });
      expect(unreachable.ok).toBe(false);
      expect(readReel(dir)!.stories).toHaveLength(8);
    },
  );

  test.skipIf(!hasFfmpeg)(
    "after a new set, asks the mirror to keep its pictures and the last set's",
    async () => {
      const config = configAt("tidy");
      const asked: (string[] | undefined)[] = [];
      let set = 0;
      let uploaded = 0;
      const mirror = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          const url = new URL(request.url);
          if (url.pathname === "/asset/newsreel/keep") {
            asked.push(((await request.json()) as { keep?: string[] }).keep);
            return Response.json({ ok: true });
          }
          expect(url.searchParams.get("set")).toBe("newsreel");
          uploaded += 1;
          return Response.json({ ok: true, url: `${url.origin}/asset/s${set}-${uploaded}.jpg` });
        },
      });
      const at = configAt("tidy", mirror.port);
      const next = () => {
        set += 1;
        uploaded = 0;
        return prepareNewsreel(at, {
          fetch: web(TITLES),
          look: async () => look(),
          now: () => NOW,
          feeds: [{ name: "Paper", url: "https://news.example/rss" }],
        });
      };
      const of = (n: number) => TITLES.map((_, i) => `s${n}-${i + 1}.jpg`);
      for (let i = 0; i < 3; i += 1) expect((await next()).ok).toBe(true);
      mirror.stop(true);
      // Each cycle first asks whether it can tidy, then names what stays.
      expect(asked.filter(Boolean).map((keep) => keep!.sort())).toEqual([
        of(1),
        [...of(1), ...of(2)],
        [...of(2), ...of(3)],
      ]);
      expect(readReel(readyDir(config))!.stories).toHaveLength(8);
    },
  );

  test("sends no pictures to a mirror that cannot remove old ones", async () => {
    const paths: string[] = [];
    const old = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        paths.push(new URL(request.url).pathname);
        return new Response("no", { status: 404 });
      },
    });
    const out = await prepareNewsreel(configAt("old", old.port), { fetch: web(TITLES) });
    old.stop(true);
    expect(out.ok).toBe(false);
    expect(paths).toEqual(["/asset/newsreel/keep"]);
  });
});

describe("showing", () => {
  const withReel = (name: string, preparedAtMs = NOW) => {
    const config = configAt(name);
    const store = new MirrorStore(config.paths.data_dir);
    mkdirSync(readyDir(config), { recursive: true });
    writeJsonState(join(readyDir(config), "newsreel.json"), {
      preparedAtMs,
      stories: TITLES.map(story),
    });
    return { config, store };
  };

  test("by name: six stories on the glass, a line to talk from, and it ends by itself", () => {
    const { config, store } = withReel("show");
    const out = showReadyScreen({ store, config, now: NOW }, "newsreel");
    expect(out.ok && out.seconds).toBe(42);
    expect(out.onGlass).toContain("1) Harbour bridge reopens (Paper, 1 hr ago)");
    const content = store.getContent(READY_ID)!;
    expect(content.presentation).toBe("page");
    expect(content.expiresAtMs).toBe(NOW + 46_000);
    expect((content.props as { reel: { stories: unknown[] } }).reel.stories).toHaveLength(6);
    store.close();
  });

  test("skips what was shown today, and says so when there is nothing new", () => {
    const { config, store } = withReel("again");
    showReadyScreen({ store, config, now: NOW }, "newsreel");
    const second = showReadyScreen({ store, config, now: NOW }, "newsreel");
    // Two unseen are not a reel: they lead, the rest repeats, and it says so.
    expect(second.onGlass).toContain("1) Museum returns bronze statue");
    expect(second.onGlass).toContain("repeats");
    expect(pick(TITLES.map(story), new Set(["k0", "k1"])).stories.map((s) => s.key)).not.toContain(
      "k0",
    );
    store.close();
  });

  test("an old reel is shown with its time, and no reel is said plainly", () => {
    const { config, store } = withReel("stale", NOW - 5 * 3_600_000);
    expect(showReadyScreen({ store, config, now: NOW }, "newsreel").onGlass).toContain(
      "the feeds have not answered",
    );
    const empty = showReadyScreen({ store, config: configAt("none"), now: NOW }, "newsreel");
    expect(empty.ok === false && empty.say).toBe("The newsreel isn't ready yet.");
    expect(showReadyScreen({ store, config, now: NOW }, "dinner").ok).toBe(false);
    store.close();
  });

  test(
    "reaches the screen's end of the socket at once, not at the next look",
    onItsOwnClock(async () => {
      let received: () => void = () => {};
      const arrived = new Promise<void>((resolve) => {
        received = resolve;
      });
      const pi = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("no")),
        websocket: {
          message(ws, data) {
            const frame = JSON.parse(String(data));
            if (frame.type === "content_upsert" && frame.content.id === READY_ID) received();
            ws.send(
              JSON.stringify({
                v: 2,
                id: `ack:${frame.id}`,
                type: "ack",
                replyTo: frame.id,
                status: "accepted",
              }),
            );
          },
        },
      });
      const { store } = withReel("wire");
      const config = configAt("wire", pi.port);
      const bridge = new MirrorBridge(config, store, {} as never);
      const ready = startReadyScreens(config, {
        flush: () => bridge.flush(),
        prepare: async () => ({ ok: false, why: "test", ms: 0 }),
      });
      bridge.start();
      // It sends nothing else until the screen has confirmed the first snapshot.
      await until(() => (bridge as unknown as { synced: boolean }).synced);
      showReadyScreen({ store, config, now: Date.now() }, "newsreel");
      // No timer runs meanwhile: were it left to one, it would never arrive.
      await inNoTime(arrived);
      ready.stop();
      bridge.stop();
      store.close();
      pi.stop(true);
    }),
  );
});

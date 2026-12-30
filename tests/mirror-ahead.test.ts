import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aheadPictures,
  dinnerProps,
  prepareDinner,
  prepareGame,
  prepareShopping,
  showAhead,
} from "../integrations/mirror/src/ahead.ts";
import { MirrorComponentSpecSchema } from "../integrations/mirror/src/protocol.ts";
import { hasFfmpeg, samplePhoto } from "./helpers/photo.ts";

const NOW = new Date(2026, 2, 4, 15, 0).getTime();
const root = mkdtempSync(join(tmpdir(), "ahead-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const config = (name: string) => ({ paths: { data_dir: join(root, name) } }) as never;
const dir = (name: string) => join(root, name, "mirror", "ready");

const photo = await samplePhoto(join(root, "dish.jpg"), 1200, 900);

function glass() {
  const put: any[] = [];
  return { put, store: { upsertContent: (c: unknown) => put.push(c) } as never };
}

describe("dinner, made ahead", () => {
  test("says when to start from when they eat and how long it takes", () => {
    expect(
      dinnerProps(
        {
          name: "Tomato rigatoni (no chili)",
          about: "Basil and parmesan.",
          minutes: 35,
          eat: "18:30",
        },
        NOW,
      ),
    ).toEqual({
      name: "Tomato rigatoni",
      detail: "Basil and parmesan · 35 minutes",
      start: "5:55",
      eat: "6:30",
    });
    expect(dinnerProps({ name: "Stew", lead: 300, eat: "18:30" }, NOW)).toEqual({
      name: "Stew",
      eat: "6:30",
    });
  });

  test.skipIf(!hasFfmpeg)(
    "shows the recipe's photo, uploading it once, and keeps it from the tidying",
    async () => {
      let uploads = 0;
      const deps = {
        dir: dir("a"),
        now: NOW,
        tonight: async () => ({ name: "Tomato rigatoni", minutes: 35, eat: "18:30", photo }),
        upload: async () => `http://127.0.0.1:8789/asset/dish${++uploads}.jpg`,
      };
      await prepareDinner(deps);
      await prepareDinner(deps);
      expect(uploads).toBe(1);
      expect(aheadPictures(dir("a"))).toEqual(["dish1.jpg"]);
      const { put, store } = glass();
      const out = showAhead({ store, config: config("a"), now: NOW }, "dinner");
      expect(out).toMatchObject({ ok: true, seconds: 60 });
      expect(put[0]).toMatchObject({
        id: "ready:dinner",
        presentation: "page",
        expiresAtMs: NOW + 60_000,
      });
      const spec = MirrorComponentSpecSchema.parse({
        component: "text_block",
        props: put[0].props,
      }) as any;
      expect(spec.props.dinner.photo).toBe("http://127.0.0.1:8789/asset/dish1.jpg");
    },
  );

  test("a photo that will not send still leaves a screen", async () => {
    await prepareDinner({
      dir: dir("b"),
      now: NOW,
      tonight: async () => ({ name: "Soup", photo }),
      upload: async () => {
        throw new Error("mirror away");
      },
    });
    const { put, store } = glass();
    expect(showAhead({ store, config: config("b"), now: NOW }, "dinner")).toMatchObject({
      ok: true,
    });
    expect(put[0].props.dinner).toEqual({ name: "Soup" });
  });

  test("says so with nothing planned, and will not show yesterday's", async () => {
    await prepareDinner({
      dir: dir("c"),
      now: NOW,
      tonight: async () => null,
      upload: async () => "",
    });
    const { put, store } = glass();
    expect(showAhead({ store, config: config("c"), now: NOW }, "dinner")).toEqual({
      ok: false,
      say: "Nothing is planned for dinner tonight.",
    });
    expect(showAhead({ store, config: config("c"), now: NOW + 86_400_000 }, "dinner")).toEqual({
      ok: false,
      say: "I don't have dinner ready yet.",
    });
    expect(put).toEqual([]);
  });
});

const crest = await samplePhoto(join(root, "crest.png"), 500, 500);

const side = (homeAway: string, abbr: string, score: string) => ({
  homeAway,
  score,
  team: {
    id: abbr,
    abbreviation: abbr,
    shortDisplayName: abbr === "HAR" ? "Harbors" : "Foxes",
    color: "008348",
    logo: `https://art.example/${abbr}.png`,
  },
});
const board = (state: string, scores: [string, string] = ["0", "0"]) => ({
  events: [
    {
      date: new Date(2026, 2, 4, 20, 0).toISOString(),
      status: { type: { state, shortDetail: "2OT - 0:41" } },
      competitions: [
        { competitors: [side("home", "FOX", scores[1]), side("away", "HAR", scores[0])] },
      ],
    },
  ],
});
const sports = (body: unknown, articles: unknown[] = []) =>
  (async (url: string) => {
    if (url.includes("scoreboard")) return Response.json(body);
    if (url.includes("news?team")) return Response.json({ articles });
    return new Response(readFileSync(url.includes("art.example") ? crest : photo));
  }) as never;
const wide = {
  width: 1500,
  height: 1000,
  words: 0,
  collage: false,
  drawn: false,
  faces: [],
  salient: [],
} as never;

async function game(name: string, fetch: never, teams = ["nba/har"]) {
  let n = 0;
  const next = await prepareGame({
    dir: dir(name),
    now: NOW,
    teams,
    fetch,
    look: async () => wide,
    upload: async (p) => `http://127.0.0.1:8789/asset/${++n}${p.slice(-4)}`,
  });
  const { put, store } = glass();
  const out = showAhead({ store, config: config(name), now: NOW }, "game");
  return { next, out, shown: put[0]?.props.game, put };
}

describe("the game, made ahead", () => {
  test.skipIf(!hasFfmpeg)(
    "before it starts: both teams, the time, their art and a photo",
    async () => {
      const about = (teams: string[], n: number) => ({
        published: `2026-03-04T1${n}:00:00Z`,
        categories: teams.map((teamId) => ({ type: "team", teamId })),
        images: [{ name: "A photo", url: `https://img.example/photo/2026/r${n}_600x400_3-2.jpg` }],
      });
      // The newest is a league-wide story: its picture is somebody else's team.
      const photos = [about(["HAR", "XYZ", "QRS"], 3), about(["HAR", "FOX"], 1)];
      const g = await game("g1", sports(board("pre"), photos));
      expect(g.shown).toMatchObject({
        away: { name: "Harbors", color: "#008348" },
        home: { name: "Foxes" },
        time: "8:00",
        when: "tonight",
      });
      expect(g.shown.photo).toBeDefined();
      expect(
        JSON.parse(readFileSync(join(dir("g1"), "game.json"), "utf8")).pictures[
          "https://img.example/photo/2026/r1_1296x864_3-2.jpg"
        ],
      ).toBeDefined();
      expect(g.shown.away.logo).toBeDefined();
      expect(g.shown.away.score).toBeUndefined();
      expect(g.next).toBe(120_000);
      expect(aheadPictures(dir("g1"))).toHaveLength(3);
      expect(
        MirrorComponentSpecSchema.parse({ component: "text_block", props: g.put[0].props }),
      ).toBeDefined();
    },
  );

  test("a tie in overtime shows both scores and stays longer", async () => {
    const g = await game("g2", sports(board("in", ["128", "128"])));
    expect(g.shown).toMatchObject({
      away: { score: "128" },
      home: { score: "128" },
      state: "2OT - 0:41",
    });
    expect(g.shown.photo).toBeUndefined();
    expect(g.out).toMatchObject({ ok: true, seconds: 90 });
    expect(g.next).toBe(30_000);
  });

  test("says why there is no game screen", async () => {
    expect((await game("g3", sports({ events: [] }))).out).toEqual({
      ok: false,
      say: "Your teams have no game today or tomorrow.",
    });
    expect((await game("g4", sports({ events: [] }), [])).out).toEqual({
      ok: false,
      say: "I don't know which teams you follow.",
    });
  });
});

describe("the shopping list, made ahead", () => {
  const items = (n: number) => async () =>
    Array.from({ length: n }, (_, i) => ({ text: `Thing ${i}` }));
  const jpeg = () => readFileSync(photo);

  test.skipIf(!hasFfmpeg)(
    "every item, a picture paid for once per set, and time to turn the pages",
    async () => {
      let painted = 0;
      const deps = {
        dir: dir("s1"),
        now: NOW,
        items: items(14),
        upload: async () => "http://127.0.0.1:8789/asset/g.jpg",
        paint: async () => {
          painted++;
          return jpeg();
        },
      };
      await prepareShopping(deps);
      await prepareShopping(deps);
      expect(painted).toBe(1);
      const { put, store } = glass();
      expect(showAhead({ store, config: config("s1"), now: NOW }, "shopping")).toMatchObject({
        ok: true,
        seconds: 60,
      });
      expect(put[0]).toMatchObject({ id: "ready:shopping", component: "text_block" });
      expect(put[0].props.list.items).toHaveLength(14);
      expect(
        MirrorComponentSpecSchema.parse({ component: "text_block", props: put[0].props }),
      ).toBeDefined();
    },
  );

  test("a changing list buys three pictures a day at most, even when sends fail", async () => {
    let painted = 0;
    for (let i = 0; i < 6; i++) {
      await prepareShopping({
        dir: dir("s2"),
        now: NOW,
        items: async () => [{ text: `New thing ${i}` }],
        upload: async () => {
          throw new Error("mirror away");
        },
        paint: async () => {
          painted++;
          return jpeg();
        },
      });
    }
    expect(painted).toBe(3);
    const { put, store } = glass();
    showAhead({ store, config: config("s2"), now: NOW }, "shopping");
    expect(put[0].props.list.picture).toBeUndefined();
  });

  test("an empty list is said, not drawn", async () => {
    await prepareShopping({ dir: dir("s3"), now: NOW, items: items(0), upload: async () => "" });
    const { put, store } = glass();
    expect(showAhead({ store, config: config("s3"), now: NOW }, "shopping")).toEqual({
      ok: false,
      say: "The shopping list is empty.",
    });
    expect(put).toEqual([]);
  });
});

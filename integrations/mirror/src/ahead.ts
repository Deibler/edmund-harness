/**
 * Screens with a picture, made before anyone asks: each is read off disk when
 * shown by name, so "show dinner" touches no network and no model.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "../../../src/config/config.ts";
import { integrationExport } from "../../../src/integrations/optional.ts";
import { log } from "../../../src/util/log.ts";
import { writeJsonState } from "../../../src/util/state-file.ts";
import { mirrorConfig } from "../config.ts";
import { publishMirrorAsset } from "./assets.ts";
import { type Look, visionLook } from "./reel.ts";
import type { MirrorStore } from "./store.ts";

const run = promisify(execFile);

export const AHEAD = ["dinner", "game", "shopping"] as const;
export type AheadName = (typeof AHEAD)[number];
export const isAhead = (name: string): name is AheadName =>
  (AHEAD as readonly string[]).includes(name);

export const aheadAbout: Record<AheadName, string> = {
  dinner: "Tonight's dinner: the dish, its picture and when to start it, about a minute.",
  game: "The followed team's game: who plays, when, or the score.",
  shopping: "The shopping list in large type, a page at a time.",
};

const readyDir = (config: Config) => join(config.paths.data_dir, "mirror", "ready");
const dayOf = (ms: number) => new Date(ms).toLocaleDateString("en-CA");
const hourAndMinute = (d: Date) =>
  `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")}`;

type Saved = {
  day: string;
  /** Null when there is nothing to show, with `none` saying so. */
  props: Record<string, unknown> | null;
  none?: string;
  /** Source of each uploaded picture and where the mirror has it. */
  pictures: Record<string, string>;
  /** Grocery pictures paid for today. */
  painted?: { day: string; count: number };
};

function read(dir: string, name: AheadName): Saved | null {
  try {
    return JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as Saved;
  } catch {
    return null;
  }
}

/** Every picture a prepared screen needs, so tidying the newsreel's leaves them. */
export function aheadPictures(dir: string): string[] {
  return AHEAD.flatMap((name) => Object.values(read(dir, name)?.pictures ?? {})).map(
    (url) =>
      new URL(url, "http://mirror").searchParams.get("name") ?? url.slice(url.lastIndexOf("/") + 1),
  );
}

// ---- dinner ----

export type Tonight = {
  name: string;
  about?: string | null;
  minutes?: number | null;
  /** Minutes from the first thing the cook does to the table. */
  lead?: number | null;
  /** When they eat, "HH:MM". */
  eat?: string | null;
  /** The recipe's own photo on this machine. */
  photo?: string | null;
};

/** This house's own kitchen, or null: a kitchen serves several households. */
async function household(config: Config): Promise<any | null> {
  const from = <T>(file: string, name: string) => integrationExport<T>("kitchen", file, name);
  const apply = await from<(c: Config) => void>("src/settings.ts", "applyKitchenConfig");
  const accounts = await from<() => any[]>("src/accounts.ts", "listAccounts");
  if (!apply || !accounts) return null;
  apply(config);
  const all = accounts();
  const wanted = mirrorConfig(config).kitchen_account;
  return (wanted ? all.find((a) => a.id === wanted) : all.length === 1 ? all[0] : null) ?? null;
}

/** The dinner that stands for tonight, from the kitchen when it is installed. */
async function kitchenTonight(config: Config, now: number): Promise<Tonight | null> {
  const from = <T>(file: string, name: string) => integrationExport<T>("kitchen", file, name);
  const nightOf = await from<(d: Date) => string>("src/journal.ts", "nightOf");
  const eveningOf = await from<(a: string, n: string, acct: any) => any>(
    "src/evenings.ts",
    "eveningOf",
  );
  const recipes = await from<(a: string) => { recipes: any[] }>("src/recipes.ts", "loadRecipes");
  if (!nightOf || !eveningOf || !recipes) return null;
  const acct = await household(config);
  if (!acct) return null;
  const current = eveningOf(acct.id, nightOf(new Date(now)), acct).current;
  if (!current) return null;
  const id: string | null = current.dish.recipe ?? null;
  const recipe = id ? recipes(acct.id).recipes.find((r) => r.id === id) : undefined;
  const site: string | undefined = acct.site?.artifact;
  const photo = site && id && /^[\w-]+$/.test(id) ? join(site, "img", "meals", `${id}.jpg`) : null;
  return {
    name: current.dish.name,
    about: recipe?.desc,
    minutes: recipe?.minutes,
    lead: current.lead,
    eat: acct.schedule?.dinner,
    photo: photo && existsSync(photo) ? photo : null,
  };
}

/** What the screen says about tonight. */
export function dinnerProps(tonight: Tonight, now: number) {
  // What was changed tonight is noted after the name; the glass wants the dish.
  const name = tonight.name.replace(/\s*\([^)]*\)\s*$/, "").trim() || tonight.name;
  const [, h, m] = /^(\d{1,2}):(\d\d)$/.exec(tonight.eat?.trim() ?? "") ?? [];
  const eat = h === undefined ? null : new Date(new Date(now).setHours(Number(h), Number(m), 0, 0));
  const lead = tonight.lead ?? tonight.minutes;
  const start = eat && lead ? new Date(eat.getTime() - lead * 60_000) : null;
  const about = tonight.about?.trim().replace(/\.$/, "");
  const detail = [
    about && about.length <= 44 ? about : null,
    tonight.minutes ? `${tonight.minutes} minutes` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    name,
    ...(detail ? { detail } : {}),
    // A start that has gone by is not an instruction any more.
    ...(start && start.getTime() > now ? { start: hourAndMinute(start) } : {}),
    ...(eat ? { eat: hourAndMinute(eat) } : {}),
  };
}

export type PrepareDeps = {
  dir: string;
  /** Puts a prepared file on the mirror and says where the screen finds it. */
  upload: (path: string) => Promise<string>;
  now?: number;
};

export async function prepareDinner(
  deps: PrepareDeps & { tonight: () => Promise<Tonight | null> },
): Promise<void> {
  const now = deps.now ?? Date.now();
  mkdirSync(deps.dir, { recursive: true });
  const before = read(deps.dir, "dinner");
  const tonight = await deps.tonight();
  const save = (saved: Omit<Saved, "day">) =>
    writeJsonState(join(deps.dir, "dinner.json"), { day: dayOf(now), ...saved });
  if (!tonight)
    return save({ props: null, none: "Nothing is planned for dinner tonight.", pictures: {} });

  const props: Record<string, unknown> = dinnerProps(tonight, now);
  const pictures: Record<string, string> = {};
  if (tonight.photo) {
    const source = `${tonight.photo}@${statSync(tonight.photo).mtimeMs}`;
    let url = before?.pictures[source];
    const cut = join(deps.dir, "dinner.jpg");
    try {
      if (!url) {
        await run(
          "ffmpeg",
          [
            "-loglevel",
            "error",
            "-y",
            "-i",
            tonight.photo,
            "-frames:v",
            "1",
            "-vf",
            "scale=1160:1160:force_original_aspect_ratio=increase:flags=lanczos,crop=1160:1160",
            "-q:v",
            "3",
            cut,
          ],
          { timeout: 30_000 },
        );
        url = await deps.upload(cut);
      }
      pictures[source] = url;
      props.photo = url;
    } catch (error) {
      log.warn("mirror", `dinner photo not sent: ${String(error).slice(0, 120)}`);
    } finally {
      rmSync(cut, { force: true });
    }
  }
  save({ props, pictures });
}

// ---- the game ----

const SPORTS: Record<string, string> = {
  nba: "basketball/nba",
  nhl: "hockey/nhl",
  nfl: "football/nfl",
  mlb: "baseball/mlb",
};
const FEED = "https://site.api.espn.com/apis/site/v2/sports";
const AGENT = { "User-Agent": "mirror-newsreel/1.0" };
/** A photo narrower than this is soft across the glass. */
const WIDE_ENOUGH = 1200;

export type GameDeps = PrepareDeps & {
  /** "league/abbreviation", in the order they matter. */
  teams: string[];
  fetch?: typeof fetch;
  look?: (path: string) => Promise<Look>;
};

type Found = { league: string; abbr: string; event: any; rank: number };

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;

/** Live first, then tonight's, then today's result, then tomorrow's. */
function rankOf(event: any, today: string): number {
  const state = event.status?.type?.state;
  if (state === "in") return 0;
  if (dayOf(Date.parse(event.date)) !== today) return 3;
  return state === "pre" ? 1 : 2;
}

async function findGame(deps: GameDeps, now: number): Promise<Found | null | "unreachable"> {
  const get = deps.fetch ?? fetch;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const found: Found[] = [];
  let answered = 0;
  for (const followed of deps.teams) {
    const [league = "", abbr = ""] = followed.split("/");
    if (!SPORTS[league]) continue;
    for (const date of [stamp(new Date(now)), stamp(tomorrow)]) {
      try {
        const response = await get(`${FEED}/${SPORTS[league]}/scoreboard?dates=${date}`, {
          headers: AGENT,
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) continue;
        answered += 1;
        const body = (await response.json()) as { events?: any[] };
        const event = body.events?.find((e) =>
          e.competitions?.[0]?.competitors?.some(
            (c: any) => c.team?.abbreviation?.toLowerCase() === abbr,
          ),
        );
        if (event) found.push({ league, abbr, event, rank: rankOf(event, dayOf(now)) });
      } catch {
        // The other day, or the other team, may still answer.
      }
    }
  }
  if (deps.teams.length && !answered) return "unreachable";
  return found.sort((a, b) => a.rank - b.rank)[0] ?? null;
}

/** A still the feed's picture server can cut to any size: id, then its size. */
const STILL = /(\/photo\/.*\/r\d+)_\d+x\d+_(?:16-9|3-2)(\.jpg)$/;

/**
 * The newest photos of this game's teams. The feed tags league-wide stories
 * with many teams, so a story counts when it is about these two only, or when
 * it is about two teams and the caption names one of ours.
 */
async function photosOf(deps: GameDeps, league: string, competitors: any[]): Promise<string[]> {
  const get = deps.fetch ?? fetch;
  const ids = competitors.map((c) => String(c.team.id));
  const names = competitors.map((c) => String(c.team.shortDisplayName || c.team.displayName));
  const found: Array<{ url: string; at: number }> = [];
  for (const c of competitors) {
    try {
      const abbr = String(c.team.abbreviation).toLowerCase();
      const response = await get(`${FEED}/${SPORTS[league]}/news?team=${abbr}&limit=50`, {
        headers: AGENT,
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { articles?: any[] };
      for (const article of body.articles ?? []) {
        const tagged: string[] = (article.categories ?? [])
          .filter((k: any) => k.type === "team")
          .map((k: any) => String(k.teamId));
        if (!tagged.some((id) => ids.includes(id))) continue;
        const image = article.images?.find((i: any) => STILL.test(i.url ?? ""));
        if (!image) continue;
        const caption = [image.caption, image.alt, image.name].join(" ");
        const ours = tagged.every((id) => ids.includes(id));
        if (ours || (tagged.length <= 2 && names.some((n) => caption.includes(n))))
          found.push({ url: image.url, at: Date.parse(article.published) || 0 });
      }
    } catch {
      // A game without a photo has its crests.
    }
  }
  // The same story sits under both teams.
  const newest = found
    .sort((a, b) => b.at - a.at)
    .map((f) => f.url.replace(STILL, "$1_1296x864_3-2$2"));
  return [...new Set(newest)].slice(0, 6);
}

/** Uploads a picture once, or gives what was uploaded from that source before. */
async function picture(
  deps: GameDeps,
  before: Saved | null,
  source: string,
  cut: (raw: string) => Promise<string | null>,
): Promise<string | null> {
  const known = before?.pictures[source];
  if (known) return known;
  const raw = join(deps.dir, "game.src");
  let made: string | null = null;
  try {
    const response = await (deps.fetch ?? fetch)(source, {
      headers: AGENT,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 12_000_000) return null;
    writeFileSync(raw, bytes);
    made = await cut(raw);
    return made ? await deps.upload(made) : null;
  } catch (error) {
    log.warn("mirror", `game picture not sent: ${String(error).slice(0, 120)}`);
    return null;
  } finally {
    rmSync(raw, { force: true });
    if (made) rmSync(made, { force: true });
  }
}

/** Writes what the game screen would show now; says how soon to look again. */
export async function prepareGame(deps: GameDeps): Promise<number> {
  const now = deps.now ?? Date.now();
  mkdirSync(deps.dir, { recursive: true });
  const before = read(deps.dir, "game");
  const found = await findGame(deps, now);
  // Offline: what was prepared stands, until the day turns.
  if (found === "unreachable") return 2 * 60_000;
  const save = (saved: Omit<Saved, "day">) =>
    writeJsonState(join(deps.dir, "game.json"), { day: dayOf(now), ...saved });
  if (!found) {
    const none = deps.teams.length
      ? "Your teams have no game today or tomorrow."
      : "I don't know which teams you follow.";
    save({ props: null, none, pictures: {} });
    return 20 * 60_000;
  }

  const { league, event, rank } = found;
  const status = event.status?.type ?? {};
  const started = status.state !== "pre";
  const pictures: Record<string, string> = {};
  const competitors: any[] = event.competitions[0].competitors;
  const team = async (side: "away" | "home") => {
    const c = competitors.find((x) => x.homeAway === side) ?? competitors[side === "away" ? 1 : 0];
    // The feed names the boxed scoreboard crest; its plain one has no background.
    const logo: string | undefined = c.team.logo?.replace("/500/scoreboard/", "/500/");
    const url = logo
      ? await picture(deps, before, logo, async (raw) => {
          const png = join(deps.dir, "crest.png");
          await run("ffmpeg", ["-loglevel", "error", "-y", "-i", raw, "-frames:v", "1", png], {
            timeout: 30_000,
          });
          return png;
        })
      : null;
    if (url) pictures[logo!] = url;
    return {
      name: c.team.shortDisplayName || c.team.displayName,
      ...(c.team.color ? { color: `#${c.team.color}` } : {}),
      ...(url ? { logo: url } : {}),
      ...(started ? { score: String(c.score ?? "0") } : {}),
    };
  };
  const away = await team("away");
  const home = await team("home");

  let photo: string | null = null;
  if (!started) {
    const look = deps.look ?? visionLook(deps.dir);
    for (const source of await photosOf(deps, league, competitors)) {
      photo = await picture(deps, before, source, async (raw) => {
        const seen = await look(raw);
        if (seen.words > 0.04 || seen.collage || seen.drawn || seen.width < WIDE_ENOUGH)
          return null;
        const jpg = join(deps.dir, "game.jpg");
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
            "scale=1680:1120:force_original_aspect_ratio=increase:flags=lanczos,crop=1680:1120",
            "-q:v",
            "4",
            jpg,
          ],
          { timeout: 30_000 },
        );
        return jpg;
      });
      if (photo) {
        pictures[source] = photo;
        break;
      }
    }
  }

  const at = new Date(event.date);
  const today = dayOf(at.getTime()) === dayOf(now);
  save({
    props: {
      away,
      home,
      time: hourAndMinute(at),
      when: today ? (at.getHours() >= 17 ? "tonight" : "today") : "tomorrow",
      ...(started && status.shortDetail ? { state: status.shortDetail } : {}),
      ...(photo ? { photo } : {}),
    },
    pictures,
  });
  return rank === 0 ? 30_000 : rank === 1 ? 2 * 60_000 : 20 * 60_000;
}

// ---- the shopping list ----

export type ListRow = { text: string; meta?: string };

/** New groceries at the head of the list mean a new picture, this often at most. */
const PICTURES_A_DAY = 3;
const IMAGE_MODEL = "google/gemini-3-pro-image";

async function kitchenList(config: Config): Promise<ListRow[] | null> {
  const acct = await household(config);
  const shopping = await integrationExport<
    (a: string) => { lines: Array<{ name: string; amount: string | null }> }
  >("kitchen", "src/shopping.ts", "shopping");
  if (!acct || !shopping) return null;
  return shopping(acct.id).lines.map((line) => ({
    text: line.name,
    ...(line.amount ? { meta: line.amount } : {}),
  }));
}

/** A photograph of these groceries, about $0.13 each (1,120 image tokens). */
async function paintGroceries(config: Config, names: string[]): Promise<Uint8Array | null> {
  const key = await integrationExport<() => string>(
    "kitchen",
    "src/openrouter.ts",
    "openrouterKey",
  );
  if (!key) return null;
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key()}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      model: IMAGE_MODEL,
      modalities: ["image", "text"],
      image_config: { aspect_ratio: "4:3" },
      messages: [
        {
          role: "user",
          content: `A still life photograph of these groceries: ${names.join(", ")}. Arranged close together, lit softly from one side, on a pure black background that reaches every edge. No text, labels, packaging print, logos, hands or people.`,
        },
      ],
    }),
  });
  if (!response.ok) return null;
  const data = (await response.json()) as any;
  const url: string | undefined = data.choices?.[0]?.message?.images?.[0]?.image_url?.url;
  if (!url?.startsWith("data:")) return null;
  return Buffer.from(url.split(",", 2)[1]!, "base64");
}

export async function prepareShopping(
  deps: PrepareDeps & {
    items: () => Promise<ListRow[] | null>;
    /** Absent when the household has not turned pictures on. */
    paint?: (names: string[]) => Promise<Uint8Array | null>;
  },
): Promise<void> {
  const now = deps.now ?? Date.now();
  mkdirSync(deps.dir, { recursive: true });
  const before = read(deps.dir, "shopping");
  const items = await deps.items();
  const save = (saved: Omit<Saved, "day">) =>
    writeJsonState(join(deps.dir, "shopping.json"), { day: dayOf(now), ...saved });
  if (!items?.length) {
    const none = items ? "The shopping list is empty." : "I can't reach the shopping list.";
    return save({ props: null, none, pictures: {}, painted: before?.painted });
  }
  const names = items.slice(0, 4).map((i) => i.text);
  const source = `groceries:${[...names].sort().join("|").toLowerCase()}`;
  const today = before?.painted?.day === dayOf(now) ? before.painted.count : 0;
  let painted = before?.painted;
  let url = before?.pictures[source];
  if (!url && deps.paint && today < PICTURES_A_DAY) {
    painted = { day: dayOf(now), count: today + 1 };
    // Counted before it is made, so a failing send cannot buy one every round.
    save({
      props: before?.props ?? null,
      none: before?.none,
      pictures: before?.pictures ?? {},
      painted,
    });
    const raw = join(deps.dir, "shopping.src");
    const cut = join(deps.dir, "shopping.jpg");
    try {
      const bytes = await deps.paint(names);
      if (bytes) {
        writeFileSync(raw, bytes);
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
            "scale=1380:-2:flags=lanczos",
            "-q:v",
            "3",
            cut,
          ],
          { timeout: 30_000 },
        );
        url = await deps.upload(cut);
      }
    } catch (error) {
      log.warn("mirror", `grocery picture not made: ${String(error).slice(0, 120)}`);
    } finally {
      rmSync(raw, { force: true });
      rmSync(cut, { force: true });
    }
  }
  save({
    props: { title: "Shopping", items: items.slice(0, 60), ...(url ? { picture: url } : {}) },
    pictures: url ? { [source]: url } : {},
    painted,
  });
}

// ---- showing ----

const STAYS_MS = 60_000;
/** The Pi turns a list's page this often. */
const PAGE_MS = 8_000;
/** A score being played is worth watching a little longer. */
const LIVE_STAYS_MS = 90_000;

function words(props: Record<string, any>): { title: string; text: string; said: string } {
  const g = props.game;
  if (g) {
    const title = `${g.away.name} at ${g.home.name}`;
    const text = g.away.score
      ? `${g.away.name} ${g.away.score}, ${g.home.name} ${g.home.score}${g.state ? `, ${g.state}` : ""}`
      : `${g.when} at ${g.time}`;
    return { title, text, said: `Game on the glass: ${title}. ${text}.` };
  }
  const l = props.shopping ?? props.list;
  if (l) {
    const names = l.items.map((i: ListRow) => i.text);
    return {
      title: l.title,
      text: names.join(", ").slice(0, 2_000),
      said: `Shopping list on the glass, ${names.length} things: ${names.join(", ")}.`,
    };
  }
  const d = props.dinner;
  const when = [d.start ? `Start at ${d.start}` : "", d.eat ? `to eat at ${d.eat}` : ""]
    .filter(Boolean)
    .join(" ");
  return {
    title: d.name,
    text: when || d.detail || d.name,
    said: `Dinner on the glass: ${d.name}. ${when}${d.photo ? "" : " (no picture of it)"}`,
  };
}

function put(store: MirrorStore, name: AheadName, props: Record<string, unknown>, until: number) {
  const key = name === "shopping" ? "list" : name;
  const { title, text } = words({ [key]: props });
  store.upsertContent(
    {
      id: `ready:${name}`,
      component: "text_block",
      presentation: "page",
      zone: "middle_center",
      lifespan: "ephemeral",
      priority: 60,
      expiresAtMs: until,
      props: { title, text, [key]: props },
    } as never,
    "ready.show",
  );
}

export function showAhead(
  deps: { store: MirrorStore; config: Config; now?: number },
  name: AheadName,
): { ok: true; onGlass: string; seconds: number } | { ok: false; say: string } {
  const now = deps.now ?? Date.now();
  const saved = read(readyDir(deps.config), name);
  if (!saved || saved.day !== dayOf(now))
    return { ok: false, say: `I don't have ${name} ready yet.` };
  if (!saved.props) return { ok: false, say: saved.none ?? `There is no ${name} to show.` };
  const rows = (saved.props as any).items?.length ?? 0;
  const stays = (saved.props as any).away?.score
    ? LIVE_STAYS_MS
    : // Long enough to see every page once: at least three to a page.
      Math.max(STAYS_MS, Math.ceil(rows / 3) * PAGE_MS);
  put(deps.store, name, saved.props, now + stays);
  const key = name === "shopping" ? "list" : name;
  return { ok: true, seconds: stays / 1000, onGlass: words({ [key]: saved.props }).said };
}

// ---- preparing while the mirror runs ----

export function startAhead(
  config: Config,
  deps: { store: MirrorStore; flush: () => void },
): { stop: () => void } {
  let stopped = false;
  const timers = new Map<AheadName, ReturnType<typeof setTimeout>>();
  const dir = readyDir(config);
  // The newsreel's set, which the mirror already tidies.
  const upload = async (path: string) => (await publishMirrorAsset(path, config, "newsreel")).url;
  const again = (name: AheadName, ms: number) => {
    if (stopped) return;
    const timer = setTimeout(() => void cycle(name), ms);
    timer.unref?.();
    timers.set(name, timer);
  };
  /** A screen already up follows what was just prepared, without staying longer. */
  const refresh = (name: AheadName) => {
    const up = deps.store.listContent().find((content) => content.id === `ready:${name}`);
    const props = read(dir, name)?.props;
    if (!up?.expiresAtMs || !props) return;
    const key = name === "shopping" ? "list" : name;
    if (JSON.stringify((up.props as Record<string, unknown>)[key]) === JSON.stringify(props))
      return;
    put(deps.store, name, props, up.expiresAtMs);
    deps.flush();
  };
  // Cheap when nothing changed: pictures are sent once.
  const prepare: Record<AheadName, () => Promise<number>> = {
    dinner: async () => {
      await prepareDinner({ dir, upload, tonight: () => kitchenTonight(config, Date.now()) });
      return 2 * 60_000;
    },
    game: () => prepareGame({ dir, upload, teams: mirrorConfig(config).teams }),
    shopping: async () => {
      await prepareShopping({
        dir,
        upload,
        items: () => kitchenList(config),
        ...(mirrorConfig(config).shopping_picture
          ? { paint: (names: string[]) => paintGroceries(config, names) }
          : {}),
      });
      return 60_000;
    },
  };
  const cycle = async (name: AheadName) => {
    let next = 5 * 60_000;
    try {
      next = await prepare[name]();
      refresh(name);
    } catch (error) {
      log.warn("mirror", `${name} not prepared: ${String(error).slice(0, 200)}`);
    }
    again(name, next);
  };
  for (const [i, name] of AHEAD.entries()) again(name, 15_000 + i * 10_000);
  return {
    stop: () => {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
    },
  };
}

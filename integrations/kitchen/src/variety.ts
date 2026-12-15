/**
 * How varied the dinners have been, counted from what was put forward.
 *
 * "He offers the same meals day in, day out" was true and nothing could see
 * it: from 2026-11-23 to 2026-12-14 the dinner text named seven dishes, three
 * of them more than once, and the only record was fourteen recipe ids. A
 * count needs something to count by, so a dinner is recorded with its main
 * protein and its format, from short fixed lists, by whoever puts it forward.
 *
 * For nights recorded before that (plans, the formula's picks, cooked meals)
 * the protein is read from the dish's name. That is a guess at a label, used
 * for a tally and for nothing else: it decides no dinner and filters none.
 */

import type { Evening } from "./evenings.ts";
import type { DishRef } from "./journal.ts";

export const PROTEINS = [
  "chicken",
  "turkey",
  "beef",
  "pork",
  "fish",
  "shrimp",
  "other seafood",
  "eggs",
  "meatless",
  "other",
] as const;
export type Protein = (typeof PROTEINS)[number];

export const FORMATS = [
  "pasta or noodles",
  "rice or grain bowl",
  "tacos or wraps",
  "soup or stew",
  "sandwich or burger",
  "skillet or stir-fry",
  "roast or sheet pan",
  "casserole or bake",
  "salad",
  "breakfast for dinner",
  "other",
] as const;

/** Words in a dish's name that give its protein away, most specific first. */
const NAMED: Array<[Protein, RegExp]> = [
  ["shrimp", /\b(shrimp|prawns?|scampi)\b/],
  ["other seafood", /\b(crab|lobster|scallops?|clams?|mussels?|calamari|sushi)\b/],
  ["fish", /\b(fish|tilapia|cod|salmon|tuna|ahi|mahi|halibut|haddock|flounder|trout|sardines?)\b/],
  ["turkey", /\bturkey\b/],
  ["chicken", /\b(chicken|oyakodon|hibachi|nuggets|drumsticks|wings)\b/],
  ["pork", /\b(pork|ham|bacon|sausage|kielbasa|chorizo|carnitas|prosciutto|banh mi)\b/],
  [
    "beef",
    /\b(beef|steaks?|burgers?|patty|meatballs?|brisket|salisbury|chili|meatloaf|chuck|sirloin|rib-?eye)\b/,
  ],
  ["eggs", /\b(eggs?|quiches?|frittata|omelet(te)?s?)\b/],
];

/** The protein a dish's name gives away, or null when it names none. */
function proteinFromName(name: string): Protein | null {
  const s = name.toLowerCase();
  // The first one named is the main: "shrimp and chicken fried rice" leads with shrimp.
  let best: { p: Protein; at: number } | null = null;
  for (const [p, re] of NAMED) {
    const at = s.search(re);
    if (at >= 0 && (!best || at < best.at)) best = { p, at };
  }
  return best?.p ?? null;
}

/** A dish's protein: as recorded, else as its name gives away. */
export function proteinOf(d: DishRef | null | undefined): Protein | null {
  if (!d) return null;
  return (d.protein as Protein | undefined) ?? proteinFromName(d.name);
}

/** One night, reduced to the dinner that counts for variety. */
export type Served = {
  night: string;
  dish: DishRef;
  protein: Protein | null;
  /** True when somebody said it was cooked; false when it was only put forward. */
  cooked: boolean;
};

/**
 * The dinner each night counts as: what was cooked when anybody said, else
 * the last dish put forward. A night with neither is left out, and so is a
 * night they ate out or had leftovers.
 */
export function served(nights: Evening[]): Served[] {
  const out: Served[] = [];
  for (const ev of nights) {
    const o = ev.outcome;
    // Out, leftovers or no dinner: whatever was put forward was not eaten.
    if (o && o.what !== "cooked" && o.what !== "other") continue;
    // They made something else and nobody said what: not the dish put forward.
    if (o?.what === "other" && !o.dish) continue;
    const dish = o?.dish ?? ev.proposals.at(-1)?.dish ?? null;
    if (!dish) continue;
    out.push({ night: ev.night, dish, protein: proteinOf(dish), cooked: !!o });
  }
  return out.sort((a, b) => a.night.localeCompare(b.night));
}

/** How many nights back a pick made without a model looks at what the nights on record hold. */
export const STEER_DAYS = 14;

/** Recipes a pick made without a model is steered away from. */
export type Steer = {
  /** Put forward or cooked lately, by anybody. */
  had: Set<string>;
  /** Turned down lately: what stood when somebody said no, or asked for something else. */
  refused: Set<string>;
};

/**
 * What the nights on record say to steer the fallback text away from. It
 * used to know only its own picks, so on a night the morning turn recorded
 * nothing it could text the dinner the household had two nights ago, or the
 * one they turned down yesterday. Read from recipe ids alone: a dish with no
 * page has no id to match and is left out.
 */
export function steerFrom(nights: Evening[], today: string, days = STEER_DAYS): Steer {
  const from = new Date(Date.parse(`${today}T12:00:00Z`) - days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const had = new Set<string>();
  const refused = new Set<string>();
  for (const ev of nights) {
    if (ev.night < from || ev.night > today) continue;
    for (const p of ev.proposals) if (p.dish.recipe) had.add(p.dish.recipe);
    if (ev.outcome?.dish?.recipe) had.add(ev.outcome.dish.recipe);
    for (const a of ev.answers) {
      if (a.verdict === "yes") continue;
      const named = a.proposal ? ev.proposals.find((p) => p.id === a.proposal) : null;
      const stood = named ?? ev.proposals.filter((p) => p.ts <= a.ts).at(-1);
      if (stood?.dish.recipe) refused.add(stood.dish.recipe);
    }
  }
  return { had, refused };
}

export type Tally = {
  nights: number;
  byProtein: Array<[Protein, number]>;
  /** Proteins from the list that did not appear at all. "other" is never missing. */
  absent: Protein[];
  byFormat: Array<[string, number]>;
  /** Nights whose protein could not be told. */
  unknown: number;
  /** Dishes named on more than one night, with how many. */
  repeats: Array<[string, number]>;
};

export function tally(rows: Served[]): Tally {
  const byP = new Map<Protein, number>();
  const byF = new Map<string, number>();
  const byDish = new Map<string, { name: string; n: number }>();
  let unknown = 0;
  for (const r of rows) {
    if (r.protein) byP.set(r.protein, (byP.get(r.protein) ?? 0) + 1);
    else unknown++;
    if (r.dish.format) byF.set(r.dish.format, (byF.get(r.dish.format) ?? 0) + 1);
    const key = r.dish.recipe ?? r.dish.name.toLowerCase();
    const was = byDish.get(key);
    byDish.set(key, { name: r.dish.name, n: (was?.n ?? 0) + 1 });
  }
  const desc = <K>(m: Map<K, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]);
  return {
    nights: rows.length,
    byProtein: desc(byP),
    absent: PROTEINS.filter((p) => p !== "other" && !byP.has(p)),
    byFormat: desc(byF),
    unknown,
    repeats: [...byDish.values()]
      .filter((d) => d.n > 1)
      .sort((a, b) => b.n - a.n)
      .map((d) => [d.name, d.n]),
  };
}

/** The tally as lines for a brief. Empty when there is nothing to count. */
export function tallyLines(t: Tally): string[] {
  if (!t.nights) return [];
  const out = [
    `- Main protein over ${t.nights} night${t.nights === 1 ? "" : "s"} with a dinner on record: ${t.byProtein.map(([p, n]) => `${p} ${n}`).join(", ") || "none told"}${t.unknown ? `, not told ${t.unknown}` : ""}.`,
  ];
  if (t.absent.length) out.push(`- Not once in that time: ${t.absent.join(", ")}.`);
  if (t.byFormat.length) {
    out.push(`- By format, where recorded: ${t.byFormat.map(([f, n]) => `${f} ${n}`).join(", ")}.`);
  }
  if (t.repeats.length) {
    out.push(
      `- Named on more than one night: ${t.repeats.map(([d, n]) => `${d} (${n} nights)`).join("; ")}.`,
    );
  }
  return out;
}

/**
 * What the house holds for a main, by protein, from each meat, seafood and
 * egg item's name. A drive to variety that ignores the house sends people to
 * the shop: in a rehearsal on 2026-12-15 two of three mornings chose beef
 * because the fortnight had none, and the house had none either.
 */
export function mainsInHouse(
  items: ReadonlyArray<{ name: string; cat: string }>,
): Array<[Protein, string[]]> {
  const by = new Map<Protein, string[]>();
  for (const it of items) {
    const p = proteinFromName(it.name);
    if (!p) continue;
    // Egg noodles and chicken broth are not a main; eggs are, wherever they are filed.
    const main = it.cat === "meat" || it.cat === "seafood" || (p === "eggs" && it.cat === "dairy");
    if (!main) continue;
    by.set(p, [...(by.get(p) ?? []), it.name]);
  }
  return PROTEINS.filter((p) => by.has(p)).map((p) => [p, by.get(p)!.sort()]);
}

/**
 * The run set against the house: which proteins they have not had lately that
 * are in the house now, and which would mean a shop.
 */
export function houseVarietyLines(
  t: Tally,
  sure: Array<[Protein, string[]]>,
  ask: Array<[Protein, string[]]>,
): string[] {
  const out: string[] = [];
  const show = (rows: Array<[Protein, string[]]>) =>
    rows.map(([p, names]) => `${p} (${names.slice(0, 4).join(", ")})`).join("; ");
  if (sure.length) out.push(`- Mains in the house, by protein: ${show(sure)}.`);
  if (ask.length) out.push(`- Mains to ask about before relying on them: ${show(ask)}.`);
  if (!t.nights) return out;
  const have = new Set(sure.map(([p]) => p));
  const counted = new Map(t.byProtein);
  const least = sure.map(([p]) => [p, counted.get(p) ?? 0] as const).sort((a, b) => a[1] - b[1]);
  const fresh = least.filter(([, n]) => n === 0).map(([p]) => p);
  if (fresh.length) {
    out.push(`- In the house and not had in that time: ${fresh.join(", ")}. Start there.`);
  } else if (least.length) {
    out.push(
      `- Everything in the house has been had in that time; least often: ${least
        .slice(0, 2)
        .map(([p, n]) => `${p} (${n})`)
        .join(", ")}. Change the format and the cuisine.`,
    );
  }
  // "meatless" is never an item: it is always there to be cooked. One that may
  // be in the house is a question for them, not a shop.
  const maybe = new Set(ask.map(([p]) => p));
  const shop = t.absent.filter((p) => !have.has(p) && !maybe.has(p) && p !== "meatless");
  if (shop.length) {
    out.push(
      `- Not had and not in the house, so a shop first: ${shop.join(", ")}. Say so if they would like one; do not build tonight on it.`,
    );
  }
  return out;
}

/**
 * What putting this dish forward would do to the run, said plainly. Facts for
 * whoever is choosing, at the moment of choosing; nothing here refuses a
 * dinner, because a person who asks for chicken again gets chicken.
 *
 * `nights` is the window to judge against, usually the two weeks before. A
 * dish counts as offered before whenever it was put forward, including on a
 * night it was turned down: offering Thursday what was refused on Tuesday is
 * the thing this is here to stop.
 */
export function varietyNotes(dish: DishRef, nights: Evening[], also: DishRef[] = []): string[] {
  const out: string[] = [];
  const history = served(nights);
  const recent = history.slice(-6);
  const protein = proteinOf(dish);
  const cap = (w: string) => `${w[0]!.toUpperCase()}${w.slice(1)}`;
  if (protein && protein !== "other") {
    const same = recent.filter((r) => r.protein === protein);
    if (same.length >= 2) {
      out.push(
        `${cap(protein)} would make ${same.length + 1} of the last ${recent.length + 1} dinners on record.`,
      );
    } else if (recent.at(-1)?.protein === protein) {
      out.push(`The last dinner on record was ${protein} too.`);
    }
  }

  const keyOf = (d: DishRef) => d.recipe ?? d.name.toLowerCase();
  const key = keyOf(dish);
  const offered: string[] = [];
  const refused: string[] = [];
  let cooked = 0;
  for (const ev of [...nights].sort((a, b) => a.night.localeCompare(b.night))) {
    const hits = ev.proposals.filter((p) => keyOf(p.dish) === key);
    if (!hits.length) continue;
    offered.push(ev.night.slice(5));
    if (ev.outcome?.what === "cooked" && ev.outcome.dish && keyOf(ev.outcome.dish) === key)
      cooked++;
    for (const a of ev.answers) {
      if (a.verdict !== "yes" && a.said && hits.some((p) => p.id === a.proposal))
        refused.push(a.said);
    }
  }
  if (offered.length) {
    out.push(
      `This same dish was put forward ${offered.length} time${offered.length === 1 ? "" : "s"} in the last two weeks (${offered.join(", ")}) and was cooked ${cooked === 0 ? "none of them" : `${cooked} of them`}.${refused.length ? ` Said back then: "${refused.at(-1)}"` : ""}`,
    );
  }
  if (dish.format) {
    const sameFormat = recent.filter((r) => r.dish.format === dish.format).length;
    if (sameFormat >= 2) {
      out.push(`${cap(dish.format)} would be ${sameFormat + 1} of the last ${recent.length + 1}.`);
    }
  }
  const twins = also.filter((a) => proteinOf(a) && proteinOf(a) === protein);
  if (twins.length) {
    out.push(
      `${twins.map((a) => a.name).join(" and ")} ${twins.length === 1 ? "is" : "are"} ${protein} as well: a second option is worth offering when it is a different kind of dinner.`,
    );
  }
  return out;
}

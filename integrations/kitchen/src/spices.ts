/**
 * Which jars the dinners have been using, and which only sit there.
 *
 * A household asked for more of its spices to be used, and the brief had
 * nothing to say about them: the house list names every jar and treats the one
 * used on 35 dinners and the one never opened alike. A note written that day
 * would name the right jars for a week. This counts them each time instead.
 *
 * Counted from the recipe pages of what was cooked, because the log alone is
 * wrong both ways: a spice comes off a shelf only when a plan happened to list
 * it, and fresh garlic has been logged as the powder.
 * Salt and black pepper are left out. They are in everything, and nobody means
 * them by "use more of the spices".
 */

import { loadCookbook } from "./cookbook.ts";
import { evidence } from "./evidence.ts";
import { dayKey, meals } from "./insights.ts";
import { lastMade } from "./made.ts";
import { slug } from "./store.ts";
import type { Item } from "./types.ts";

/** How far back a jar counts as used lately. Long enough for one to come round again. */
export const SPICE_DAYS = 60;
/** Fewer dinners than this say nothing about a habit. */
const ENOUGH = 5;

type Jar = Pick<Item, "id" | "name" | "aliases">;

/** Words that say what state a spice is in, not which one it is. */
const STATE = new Set("dried ground whole grinder seasoning and the of".split(" "));
const EVERYDAY = /^((table|sea|kosher|fine) )?salt$|\bblack pepper\b|\bpeppercorns?\b/i;

const wordsOf = (name: string): string[] => [
  ...new Set(
    (
      name
        .toLowerCase()
        .replace(/['’]/g, "")
        .match(/[a-z]+/g) ?? []
    ).filter((w) => !STATE.has(w)),
  ),
];
const within = (a: string[], b: string[]) => a.every((w) => b.includes(w));

/**
 * The jar an ingredient names, or null. The same words in any order first
 * ("Dried parsley" is "Parsley, dried"), then a shorter way of saying a longer
 * name ("Cajun rub"). One word is never enough for the second: fresh garlic is
 * not the garlic powder, and paprika is not the smoked kind.
 */
export function jarNamed<T extends Jar>(ingredient: string, jars: readonly T[]): T | null {
  const want = wordsOf(ingredient);
  if (!want.length) return null;
  const names = (j: T) => [j.name, ...j.aliases].map(wordsOf);
  const same = jars.find((j) => names(j).some((n) => n.length === want.length && within(want, n)));
  if (same) return same;
  if (want.length < 2) return null;
  const inside = jars.filter((j) => names(j).some((n) => within(want, n)));
  return inside.length === 1 ? inside[0]! : null;
}

export type SpiceUse = {
  days: number;
  /** Cooked dishes whose seasoning is known. */
  dishes: number;
  /** Jars in the house that were used, most often first. */
  used: Array<{ name: string; n: number }>;
  /** Jars in the house that no dish used, leaving out any that are nearly empty. */
  idle: string[];
  /** Jars that are nearly empty. */
  low: string[];
};

export function spiceUse(account: string, now = new Date(), days = SPICE_DAYS): SpiceUse {
  const jars = evidence(account, { now: now.getTime() })
    .map((e) => e.item)
    .filter((i) => i.cat === "spice" && !EVERYDAY.test(i.name));
  const recipes = loadCookbook(account);
  const count = new Map<string, number>();
  let dishes = 0;
  for (const m of meals(account, new Date(now.getTime() - days * 86_400_000))) {
    if (m.at > now) continue;
    const one = new Map([[slug(m.name), dayKey(m.at)]]);
    const page = recipes.find((r) => lastMade(one, r));
    // The page says what went in. The log is only asked when there is no page:
    // it has filed fresh garlic under the garlic powder.
    const seen = new Set(
      page?.ingredients.length
        ? page.ingredients.flatMap((i) => jarNamed(i.name, jars)?.id ?? [])
        : m.items.map((i) => i.id).filter((id) => jars.some((j) => j.id === id)),
    );
    // With neither, how it was seasoned is not known.
    if (!page?.ingredients.length && !seen.size) continue;
    dishes++;
    for (const id of seen) count.set(id, (count.get(id) ?? 0) + 1);
  }
  const low = (j: Item) => j.level === "low";
  return {
    days,
    dishes,
    used: jars
      .filter((j) => count.has(j.id))
      .map((j) => ({ name: j.name, n: count.get(j.id)! }))
      .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)),
    idle: jars
      .filter((j) => !count.has(j.id) && !low(j))
      .map((j) => j.name)
      .sort(),
    low: jars
      .filter(low)
      .map((j) => j.name)
      .sort(),
  };
}

/** The count as lines for a brief. Empty until there are enough dishes to call it a habit. */
export function spiceLines(u: SpiceUse): string[] {
  if (u.dishes < ENOUGH) return [];
  const out: string[] = [];
  const often = u.used.filter((s) => s.n >= 3).slice(0, 6);
  const rare = u.used.filter((s) => s.n === 1).map((s) => s.name);
  if (often.length) {
    out.push(
      `- Spices leaned on most over ${u.dishes} cooked dishes in ${u.days} days: ${often.map((s) => `${s.name} (${s.n})`).join("; ")}.`,
    );
  }
  if (u.idle.length) {
    out.push(
      `- Spices in the house that none of those used: ${u.idle.join("; ")}.${rare.length ? ` Used once: ${rare.join("; ")}.` : ""} Let one of these lead the seasoning when it suits the dish. A blend often carries salt, so cut the salt you add.`,
    );
  }
  if (u.low.length)
    out.push(`- Nearly empty, so do not build a dish on them: ${u.low.join("; ")}.`);
  return out;
}

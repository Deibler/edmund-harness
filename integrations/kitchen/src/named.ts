/**
 * Which item in the house a recipe's ingredient names.
 *
 * A recipe's `needs` are meant to be ledger ids, and the ledger's ids carry
 * the brand and the pack size somebody typed off a receipt
 * (`brandco-grated-parmesan-7-oz`). Whoever writes a recipe sees the item's
 * name, so a need is often the name instead: of the 239 distinct needs in one
 * household's cookbook on 2026-12-15, 53 were display names ("Tilapia
 * fillets") that an id lookup could not find, and both recipes written in a
 * rehearsal that day named something in the fridge by a slug of its name. The
 * lookup then said the house lacked it, and cooking the dish took nothing off
 * the shelves.
 *
 * Three ways a need names an item, strictest first: its id, its name or an
 * alias, and its name without the pack size. Nothing looser: "eggs" is inside
 * "wide egg noodles" and "butter" inside "peanut butter", and a wrong yes
 * tells somebody they have what they do not. Matching a need of two or more
 * words against the end of a longer name was measured too and found nothing
 * in that cookbook, so it is not here.
 */

import { slug } from "./store.ts";
import type { Item } from "./types.ts";

type Named = Pick<Item, "id" | "name" | "aliases" | "gone">;

/** Words that say how much of a thing a pack holds, not what the thing is. */
const SIZE = new Set(
  "oz lb lbs g kg ml l ct count pack pk box bag bottle jar can cans pkg x fl gal qt pt dozen".split(
    " ",
  ),
);

/** An item's name as a slug with the bracketed part and the pack size left out. */
export function coreName(name: string): string {
  const words =
    name
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .match(/[a-z0-9]+/g) ?? [];
  return words.filter((w) => !/^\d/.test(w) && !SIZE.has(w)).join("-");
}

/** Every item a need names, by the strictest rule that finds any. */
export function itemsNamed<T extends Named>(need: string, items: Readonly<Record<string, T>>): T[] {
  const want = slug(need);
  const own = items[want];
  if (own) return [own];
  const all = Object.values(items);
  const byName = all.filter(
    (i) => slug(i.name) === want || i.aliases.some((a) => slug(a) === want),
  );
  if (byName.length) return byName;
  return all.filter((i) => coreName(i.name) === want || coreName(i.id.replace(/-/g, " ")) === want);
}

/**
 * The id a need should carry: the item it names that is in the house, else
 * one it names that has run out, else its own slug. Among several in the
 * house the first by id, so the answer does not change between two reads.
 */
export function needId(need: string, items: Readonly<Record<string, Named>>): string {
  const hits = itemsNamed(need, items).sort((a, b) => a.id.localeCompare(b.id));
  return (hits.find((h) => !h.gone) ?? hits[0])?.id ?? slug(need);
}

export type Linked = {
  needs: Array<[string, number | null]>;
  /** Needs that were given another id, with the name of the item they now carry. */
  moved: Array<{ from: string; to: string; name: string }>;
  /** Needs that name nothing the ledger has ever held. */
  unknown: string[];
};

/**
 * A recipe's needs, each carrying the id of the item it names. Two needs that
 * turn out to name one item become one line, with their amounts added.
 */
export function linkNeeds(
  needs: ReadonlyArray<readonly [string, number | null]>,
  items: Readonly<Record<string, Named>>,
): Linked {
  const out = new Map<string, number | null>();
  const moved: Linked["moved"] = [];
  const unknown: string[] = [];
  for (const [need, qty] of needs) {
    const id = needId(need, items);
    const item = items[id];
    if (!item) unknown.push(id);
    else if (id !== need) moved.push({ from: need, to: id, name: item.name });
    const had = out.get(id);
    out.set(id, out.has(id) ? (had == null || qty == null ? null : had + qty) : qty);
  }
  return { needs: [...out.entries()], moved, unknown };
}

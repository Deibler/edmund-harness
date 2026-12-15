/**
 * Recipes that have been written out in full, and their variants.
 *
 * The catalog (`recipes.ts`) knows enough to answer "can we cook this"; a
 * written recipe has amounts, order and technique. Writing one costs a model
 * call, so it is written once and kept as a document per dish. A variant (the
 * dish rebuilt around what the house has) records its parent, and the site
 * groups them as one dish with several versions.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountDir } from "./accounts.ts";
import { linkNeeds } from "./named.ts";
import { fold, nowIso, slug } from "./store.ts";
import type { Item } from "./types.ts";
import { ID_MAX, safeId } from "./util.ts";

type Ingredient = {
  /** Display line, e.g. "Yellow onion". */
  name: string;
  /** Display amount, e.g. "1 medium, diced". Free text: recipe amounts are prose. */
  amount: string;
  /** Ledger slug when this maps to tracked stock, for live availability per line. */
  item?: string | null;
  note?: string | null;
};

type Step = {
  n: number;
  title: string;
  body: string;
  /** Minutes this step takes, when it is a timed one. Drives the page timer. */
  minutes?: number | null;
  /**
   * What this step puts in the pan and how much of it, by `ingredients` name.
   * The per-step amount is what the cook needs mid-step; the ingredient list
   * holds the shopping amount.
   */
  uses?: Array<{ ingredient: string; amount?: string | null }>;
  /** The step as single actions, in order. `body` is then the one-line why. */
  parts?: string[];
  /** How to tell the step is finished, in what you can see, hear or smell. */
  watch?: string | null;
  /**
   * Technique ids from `techniques.ts` the step demonstrates. When absent, the
   * page infers them from the step's words.
   */
  techniques?: string[];
};

export type BuiltRecipe = {
  id: string;
  /** Parent recipe id when this is a variant of another dish, else null. */
  base: string | null;
  name: string;
  desc: string;
  minutes: number;
  serves: number;
  /** Ledger slugs consumed, same shape as the catalog, for cookability. */
  needs: Array<[string, number | null]>;
  ingredients: Ingredient[];
  steps: Step[];
  /** Why this variant exists, e.g. "no cream in the house, built on milk". */
  variantReason?: string | null;
  built: string;
  builtBy?: string | null;
  cat: string;
};

function dir(account: string): string {
  return join(accountDir(), account, "cookbook");
}

/**
 * The one place a recipe id becomes a path. Ids arrive from the model, from
 * URLs and from public site callbacks, so a traversal is refused here rather
 * than at each caller.
 */
function recipePath(account: string, id: string): string {
  if (!safeId(id)) {
    throw new Error(
      `"${id}" is not a recipe id: lowercase letters, digits and dashes only, ${ID_MAX} characters at most.`,
    );
  }
  return join(dir(account), `${id}.json`);
}

/** A written recipe, or null. A malformed id is "not a recipe" here; writing with one throws. */
/**
 * A recipe as every reader gets it: each need carrying the id of the item in
 * the house it names (`named.ts`). Done here, where a recipe is read, because
 * the readers are many (what is cookable, what a cooked dinner takes off the
 * shelves, cost, fit, the page) and only the page repaired a need that was
 * written as a name. A recipe whose needs cannot be read is returned as it
 * is: one odd file costs that recipe's links, not the cookbook.
 */
function linked(r: BuiltRecipe, items: Readonly<Record<string, Item>>): BuiltRecipe {
  // A string is iterable too, and would come back as a need for each letter.
  if (!Array.isArray(r.needs)) return r;
  try {
    return { ...r, needs: linkNeeds(r.needs, items).needs };
  } catch {
    return r;
  }
}

export function getRecipe(account: string, id: string): BuiltRecipe | null {
  if (!safeId(id)) return null;
  const p = recipePath(account, id);
  if (!existsSync(p)) return null;
  try {
    return linked(JSON.parse(readFileSync(p, "utf8")) as BuiltRecipe, fold(account));
  } catch {
    // One unreadable recipe costs that recipe, not the cookbook.
    return null;
  }
}

export function loadCookbook(account: string): BuiltRecipe[] {
  const d = dir(account);
  if (!existsSync(d)) return [];
  const items = fold(account);
  return readdirSync(d)
    .filter((f) => f.endsWith(".json") && !f.startsWith("_"))
    .map((f) => {
      try {
        return linked(JSON.parse(readFileSync(join(d, f), "utf8")) as BuiltRecipe, items);
      } catch {
        return null;
      }
    })
    .filter((r): r is BuiltRecipe => r !== null);
}

export function saveRecipe(
  account: string,
  r: Omit<BuiltRecipe, "built"> & { built?: string },
): BuiltRecipe {
  const d = dir(account);
  mkdirSync(d, { recursive: true });
  const full: BuiltRecipe = { ...r, built: r.built ?? nowIso() };
  writeFileSync(recipePath(account, full.id), JSON.stringify(full, null, 2));
  return full;
}

/**
 * The id for a variant of `baseId`, e.g. `chicken-rice--no-cream`. The double
 * dash keeps the parent recoverable from the id alone (see `baseIdOf`).
 */
export function variantId(baseId: string, label: string): string {
  return `${baseId}--${fitSlug(slug(label), Math.max(8, ID_MAX - baseId.length - 2))}`;
}

/** A slug cut to `max` characters, at a word when one is near, so a long name still makes an id. */
export function fitSlug(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const at = cut.lastIndexOf("-");
  return (at >= max / 2 ? cut.slice(0, at) : cut).replace(/-+$/, "");
}

/** How many numbered ids are tried for a cut name before the last is used. */
const ID_TRIES = 20;

/**
 * The id a recipe saved without one gets: its name as a slug, under its base
 * when it is a variant, cut to fit.
 *
 * A name too long for an id used to be refused, with a message about
 * characters, and the whole recipe was sent again under a shorter name: 5 of
 * 19 saves in three rehearsals, and one id in a real cookbook sits exactly on
 * the limit. A cut id can be shared by two long names, so one that already
 * belongs to a dish of another name is numbered; the same name gets the same
 * id, which is how a recipe is saved again to correct it.
 */
export function newRecipeId(account: string, name: string, base?: string | null): string {
  const whole = base ? `${base}--${slug(name)}` : slug(name);
  const fitted = base ? variantId(base, name) : fitSlug(whole, ID_MAX);
  if (fitted === whole) return whole;
  let id = fitted;
  for (let n = 2; n <= ID_TRIES; n++) {
    const there = getRecipe(account, id);
    if (!there || there.name === name) break;
    id = `${fitSlug(fitted, ID_MAX - String(n).length - 1)}-${n}`;
  }
  return id;
}

export function baseIdOf(r: Pick<BuiltRecipe, "id" | "base">): string {
  return r.base ?? (r.id.includes("--") ? r.id.split("--")[0]! : r.id);
}

export type RecipeGroup = {
  baseId: string;
  /** The original dish if it has been built, else the earliest variant. */
  primary: BuiltRecipe;
  variants: BuiltRecipe[];
};

/** Group a cookbook into one entry per dish, variants nested underneath. */
export function groupRecipes(recipes: BuiltRecipe[]): RecipeGroup[] {
  const byBase = new Map<string, BuiltRecipe[]>();
  for (const r of recipes) {
    const b = baseIdOf(r);
    (byBase.get(b) ?? byBase.set(b, []).get(b)!).push(r);
  }
  const groups: RecipeGroup[] = [];
  for (const [baseId, rs] of byBase) {
    const sorted = [...rs].sort((a, b) => a.built.localeCompare(b.built));
    const primary = sorted.find((r) => r.id === baseId) ?? sorted[0]!;
    groups.push({ baseId, primary, variants: sorted.filter((r) => r.id !== primary.id) });
  }
  return groups.sort((a, b) => b.primary.built.localeCompare(a.primary.built));
}

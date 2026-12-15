/**
 * What to buy, and why each line is there.
 *
 * A list holds commitments only, in four groups that are never mixed: gaps in a
 * meal somebody planned, staples that ran out, items assumed out because nobody
 * answered a follow-up, and lines somebody wrote. Everything else is a
 * suggestion and lives in a separate tray; mixed into the list, a suggestion
 * makes every other line suspect.
 *
 * Nothing here writes. The list is a fold over the ledger, open plans, the
 * written list and the restock book, so it is never stale.
 */

import { isConvenience } from "./foods.ts";
import { ASSUMED_SRC, history } from "./history.ts";
import { nightOf } from "./journal.ts";
import { KITCHEN, type ListEntry, readList, removeFromList } from "./list.ts";
import { coreName, itemsNamed } from "./named.ts";
import { cookable, loadRecipes, offered } from "./recipes.ts";
import { dispositionOf, onRunOut, readBook, skipped, unskip } from "./restock.ts";
import { fold, openPlans, readLog, slug } from "./store.ts";
import type { Category, Item } from "./types.ts";

export { purchaseHistory, tripKey } from "./history.ts";

/** Why a line is on the list. The page renders these as its section headings. */
type Reason = "asked" | "staple" | "meal" | "assumed";

export type Line = {
  /** Stable handle for ticking, editing and removal. */
  key: string;
  name: string;
  amount: string | null;
  /** Ledger slug when this maps to a tracked item; null for a free-text line. */
  item: string | null;
  cat: Category | null;
  reason: Reason;
  /** One clause a human can check, e.g. "for Thursday's chicken parm". */
  why: string;
  /** Days since this was last bought, when it has ever been bought. */
  bought?: number | null;
  /** A written line's author, as recorded; null when nobody was. */
  by?: string | null;
  /** Days since a written line was asked for, or since a run-out was noticed. */
  days?: number | null;
  /** Shopping trips made since then that did not bring it home. */
  passed?: number | null;
};

export type Suggestion = {
  key: string;
  name: string;
  item: string;
  cat: Category | null;
  /**
   * "restock": this ran out, do you want it again. "unlock": buying this opens
   * up dishes, a fresh decision each time.
   */
  kind: "restock" | "unlock";
  /** Recipe names this would make cookable. Empty for a plain restock ask. */
  unlocks: string[];
  why: string;
  bought?: number | null;
};

/** Why a thing is off the list, as a kind a reader can count by. */
export type HeldKind =
  /** The kitchen's own written line, lapsed. */
  | "lapsed"
  /** "Not this trip." */
  | "skip"
  /** Bought once and never cooked with, or called a one-off. */
  | "oneoff"
  /** Assumed out a while ago and never confirmed. */
  | "unconfirmed"
  /** Ran out long ago, or shopping trips have passed it by. */
  | "old"
  /** Ideas left out of the tray. */
  | "more";

export type Held = { name: string; why: string; kind: HeldKind };

type Group = {
  id: Reason;
  title: string;
  note: string;
  lines: Line[];
};

export type Shopping = {
  groups: Group[];
  /** Every line across every group, in display order. */
  lines: Line[];
  suggestions: Suggestion[];
  /** Things deliberately kept off, with the reason, so an omission can be explained. */
  held: Held[];
  /**
   * Lines a person asked for that shopping trip after shopping trip has not
   * brought home. They stay, because nobody but the person can say they are
   * no longer wanted; this is the list of what to ask about.
   */
  stale: Line[];
};

const DAY = 86400000;

/** How long a run-out nobody confirmed is shown at all, on the list or in the tray. */
const ASSUMED_SHOWN_DAYS = 10;

/** How many "buy this and dinners open up" ideas the tray will ever show. */
const UNLOCK_CAP = 6;

/** Leftovers are food, not groceries. */
export const isBuyable = (id: string, name = ""): boolean =>
  !id.startsWith("leftover-") && !/\bleftovers?\b/i.test(name);

/** A run-out older than this is history, not something to offer buying again. */
const OFFER_WITHIN_DAYS = 21;

/**
 * Shopping trips that can pass a thing by before the list stops saying to buy
 * it. One trip proves little (a warehouse run is not a grocery run); three in
 * a row without it is the household answering.
 */
export const PASSED_OVER_TRIPS = 3;

function daysSince(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((now - t) / DAY));
}

/**
 * Why a written line is no longer on the list, or null while it stands.
 *
 * Only the kitchen's own lines lapse. A line a person asked for is theirs
 * until it is bought or they say otherwise. The kitchen's are guesses at what
 * is wanted, and a guess nobody acted on has been answered: the dinner it was
 * for is over, or the household has shopped and shopped again without it.
 * Until 2026-12-15 nothing took such a line off, and a list read as "go and
 * buy all of this" was mostly ingredients for dinners weeks past.
 */
export function lapsed(
  w: Pick<ListEntry, "by" | "night" | "why">,
  at: { today: string; days: number | null; passed: number },
): string | null {
  if (w.by !== KITCHEN) return null;
  if (w.night && w.night < at.today) {
    return `the kitchen added it for dinner on ${w.night}, which has passed`;
  }
  if (at.passed >= PASSED_OVER_TRIPS) {
    return `the kitchen added it and ${at.passed} shopping trips have passed it by`;
  }
  if ((at.days ?? 0) > OFFER_WITHIN_DAYS) {
    return `the kitchen added it ${at.days} days ago and it was never bought`;
  }
  return null;
}

/** Out, or a human looked and said it was running low. */
const needsBuying = (i: Item): boolean => i.gone || i.level === "low";

export function shopping(account: string, now = Date.now()): Shopping {
  const events = readLog(account);
  const items = fold(account);
  const book = readBook(account);
  const written = readList(account).entries;
  const plans = openPlans(account, events);
  const hist = history(events);
  const { trips, shopsBy } = hist;
  const lastBought = new Map<string, string>();
  for (const [id, x] of hist.items) if (x.lastBought) lastBought.set(id, x.lastBought);
  // Unlock ideas are suggestions, so they come from what may be offered.
  const recipes = offered(account, loadRecipes(account).recipes);

  const held: Held[] = [];
  const age = (id: string) => daysSince(lastBought.get(id), now);
  /** Trips made since a moment that is still in the past. */
  const tripsSince = (iso: string | null | undefined) =>
    iso && Number.isFinite(Date.parse(iso)) ? Math.max(0, trips - shopsBy(iso)) : 0;
  const today = nightOf(new Date(now));

  /* ── 1. lines somebody wrote down ───────────────────────────────────────── */
  //
  // A person's line is never second-guessed. The kitchen's own lapse.
  const asked: Line[] = [];
  for (const w of written) {
    const since = w.renewed ?? w.added;
    const days = daysSince(since, now);
    const passed = tripsSince(since);
    const gone = lapsed(w, { today, days, passed });
    if (gone) {
      held.push({ name: w.name, why: gone, kind: "lapsed" });
      continue;
    }
    asked.push({
      key: w.key,
      name: w.name,
      amount: w.amount ?? null,
      item: w.item ?? null,
      cat: (w.cat as Category) ?? items[w.item ?? ""]?.cat ?? null,
      reason: "asked" as const,
      why: w.why || "you added this",
      bought: w.item ? age(w.item) : null,
      by: w.by ?? null,
      days,
      passed,
    });
  }
  const claimed = new Set(asked.flatMap((a) => [a.key, a.item ?? ""]));

  /* ── 2. gaps in an open plan: they leave when the plan is settled ──────── */
  const meal: Line[] = [];
  for (const p of Object.values(plans)) {
    for (const l of p.lines) {
      if (!l.short || !isBuyable(l.item, l.name) || claimed.has(l.item)) continue;
      claimed.add(l.item);
      meal.push({
        key: l.item,
        name: l.name,
        amount: l.qty !== null ? `${l.qty}${l.unit ? ` ${l.unit}` : ""}` : null,
        item: l.item,
        cat: items[l.item]?.cat ?? null,
        reason: "meal",
        why: `for ${p.meal}`,
        bought: age(l.item),
      });
    }
  }

  /* ── 3. run-outs ────────────────────────────────────────────────────────── */
  //
  // Proven staples are listed (`onRunOut`), other recent run-outs are offered in
  // the tray, one-offs never cooked with are dropped. A run-out nobody confirmed
  // (the kitchen assumed it) goes through exactly the same rules, including
  // every answer the household gave; it is only shown under its own heading
  // and worded as a guess.
  const staple: Line[] = [];
  const assumed: Line[] = [];
  const restockAsks: Suggestion[] = [];

  for (const it of Object.values(items)) {
    if (!needsBuying(it) || claimed.has(it.id)) continue;
    if (!isBuyable(it.id, it.name)) continue;
    const line = {
      key: it.id,
      name: it.name,
      amount: null,
      item: it.id,
      cat: it.cat,
      bought: age(it.id),
    };
    // Worded as a guess when the kitchen assumed it rather than anybody saying so.
    const guess =
      it.decided?.src === ASSUMED_SRC ? (it.gone ? "probably out" : "probably low") : null;
    const ranOut = daysSince(it.decided?.at, now);
    const passed = tripsSince(it.decided?.at);
    if (skipped(book, it.id, trips, shopsBy)) {
      held.push({ name: it.name, why: "not this trip", kind: "skip" });
      continue;
    }
    const seen = hist.items.get(it.id) ?? { trips: 0, mealUses: 0 };
    const fate = onRunOut(book, it.id, it.cat, seen);
    if (fate === "drop") {
      held.push({
        name: it.name,
        why:
          dispositionOf(book, it.id) === "never"
            ? "you said this was a one-off"
            : "bought once and never cooked with",
        kind: "oneoff",
      });
      continue;
    }
    // An assumption nobody acted on for this long is no longer news.
    if (guess && (ranOut ?? 0) > ASSUMED_SHOWN_DAYS) {
      held.push({
        name: it.name,
        why: "assumed out a while ago and never confirmed",
        kind: "unconfirmed",
      });
      continue;
    }
    // A staple is listed because the house buys it again when it runs out.
    // Three trips that did not is the house saying it does not, this time:
    // it goes back to being a question. A standing "always" is their word
    // and outlasts that. (Before 2026-12-15 nothing aged a staple off, and
    // one stayed "out" through eleven trips.)
    const passedOver = passed >= PASSED_OVER_TRIPS && dispositionOf(book, it.id) !== "always";
    if (fate === "list" && !passedOver) {
      claimed.add(it.id); // so it cannot also appear in the tray
      const more = { days: ranOut, passed };
      if (guess) assumed.push({ ...line, ...more, reason: "assumed", why: guess });
      else
        staple.push({
          ...line,
          ...more,
          reason: "staple",
          why: it.gone ? "out" : "running low",
        });
      continue;
    }
    if ((ranOut ?? 0) > OFFER_WITHIN_DAYS) {
      held.push({
        name: it.name,
        why: passedOver
          ? `out for ${ranOut} days, and ${passed} shopping trips have passed it by`
          : "ran out a while ago",
        kind: "old",
      });
      continue;
    }
    restockAsks.push({
      key: it.id,
      name: it.name,
      item: it.id,
      cat: it.cat,
      kind: "restock",
      unlocks: [],
      why: passedOver
        ? `${it.gone ? "ran out" : "running low"}, and ${passed} shopping trips have passed it by`
        : (guess ?? (it.gone ? "ran out" : "running low")),
      bought: age(it.id),
    });
  }
  // What they cook with most is what they most likely want back.
  const uses = (id: string) => hist.items.get(id)?.mealUses ?? 0;
  restockAsks.sort((a, b) => uses(b.item) - uses(a.item));

  /* ── 4. unlock suggestions: the tray, not the list ─────────────────────── */
  //
  // Scored on presence only, like `cookable`.
  const unlocks = new Map<string, { name: string; recipes: string[] }>();
  for (const c of cookable(items, recipes)) {
    if (c.ready || c.missing.length > 2) continue;
    for (const m of c.missing) {
      if (!isBuyable(m.id, m.name) || claimed.has(m.id)) continue;
      // Only food this house has bought before (the catalog is shared), and
      // never snacks.
      const owned = items[m.id];
      if (!owned || isConvenience(owned)) continue;
      if (dispositionOf(book, m.id) === "never") continue;
      if (skipped(book, m.id, trips, shopsBy)) continue;
      const e = unlocks.get(m.id) ?? { name: m.name, recipes: [] };
      e.recipes.push(c.recipe.name);
      unlocks.set(m.id, e);
    }
  }
  const asking = new Set(restockAsks.map((s) => s.item));
  for (const s of restockAsks) {
    const u = unlocks.get(s.item);
    if (u) s.unlocks = u.recipes;
  }
  // Capped at UNLOCK_CAP so the tray reads as a suggestion, not a catalog dump.
  const unlockSuggestions: Suggestion[] = [...unlocks.entries()]
    .filter(([id]) => !asking.has(id))
    .map(([id, u]) => ({
      key: id,
      name: u.name,
      item: id,
      cat: items[id]?.cat ?? null,
      kind: "unlock" as const,
      unlocks: u.recipes,
      why: `${u.recipes.length} dish${u.recipes.length === 1 ? "" : "es"} away`,
      bought: age(id),
    }))
    .sort((a, b) => b.unlocks.length - a.unlocks.length || a.name.localeCompare(b.name));
  const trimmed = Math.max(0, unlockSuggestions.length - UNLOCK_CAP);
  if (trimmed) {
    held.push({
      name: `${trimmed} more idea${trimmed === 1 ? "" : "s"}`,
      why: "would open up fewer dishes than the ones shown",
      kind: "more",
    });
  }

  const groups: Group[] = (
    [
      {
        id: "meal",
        title: "For a meal you planned",
        lines: meal,
        note: "These leave on their own when the meal is cooked or called off.",
      },
      {
        id: "staple",
        title: "Out of something you keep",
        lines: staple,
        note: "Ran out or a shelf check said running low.",
      },
      {
        id: "assumed",
        title: "Assumed to be low/out:",
        lines: assumed,
        note: "Nobody confirmed these. Tick any you still have: it goes back in the kitchen, and a tick here is not counted as shopping.",
      },
      {
        id: "asked",
        title: "You added these",
        lines: asked,
        note: "Nothing here is derived. Yours to edit or remove.",
      },
    ] satisfies Group[]
  ).filter((g) => g.lines.length > 0);

  const order = (s: Suggestion) => (s.kind === "restock" ? 0 : 1);
  // Restocks keep their most-cooked-first order; unlock ideas follow, by reach.
  const suggestions = [...restockAsks, ...unlockSuggestions.slice(0, UNLOCK_CAP)].sort(
    (a, b) =>
      order(a) - order(b) ||
      (a.kind === "unlock"
        ? b.unlocks.length - a.unlocks.length || a.name.localeCompare(b.name)
        : 0),
  );

  const stale = asked.filter((l) => (l.passed ?? 0) >= PASSED_OVER_TRIPS);
  return { groups, lines: groups.flatMap((g) => g.lines), suggestions, held, stale };
}

/** Shopping trips this kitchen has seen; what spends a "not this trip". */
export const tripCount = (account: string): number => history(readLog(account)).trips;

export type AnswerTarget = { ok: true; id: string; name: string } | { ok: false; why: string };

/**
 * The item a shopping answer ("always", "never", "not this trip") is about.
 *
 * The model usually answers with the name it read, which may not slug to the id
 * (a member's line can carry a prefix: `sam-s-flour-tortillas`). Candidates are
 * the list, the tray and the ledger; rules run narrowest first (id, slug, name,
 * then a unique prefixed ending). No match or several matches is refused.
 */
export function answerTarget(account: string, said: string): AnswerTarget {
  const names = new Map<string, string>();
  for (const [id, it] of Object.entries(fold(account))) names.set(id, it.name);
  const s = shopping(account);
  for (const l of s.lines) if (l.item) names.set(l.item, l.name);
  for (const x of s.suggestions) names.set(x.item, x.name);

  const raw = said.trim();
  if (!raw) return { ok: false, why: "The answer did not name an item." };
  const want = slug(raw);
  const lower = raw.toLowerCase();
  const rules: Array<(id: string, name: string) => boolean> = [
    (id) => id === raw,
    (id) => id === want,
    (_, name) => name.trim().toLowerCase() === lower,
    (id) => want.length > 0 && id.endsWith(`-${want}`),
  ];
  for (const rule of rules) {
    const hits = [...names].filter(([id, name]) => rule(id, name));
    if (hits.length === 1) return { ok: true, id: hits[0]![0], name: hits[0]![1] };
    if (hits.length > 1)
      return {
        ok: false,
        why: `"${raw}" could be ${hits.map(([id]) => id).join(", ")}. Answer with one of those.`,
      };
  }
  const words = want.split("-").filter((w) => w.length > 2);
  const near = [...names.keys()].filter((id) => words.some((w) => id.includes(w))).slice(0, 6);
  const close = near.length ? ` Close: ${near.join(", ")}.` : "";
  return {
    ok: false,
    why: `Nothing on the list, in the tray or in the ledger is "${raw}".${close}`,
  };
}

export type WrittenTarget =
  | { ok: true; entry: ListEntry }
  | { ok: false; why: string; derived?: Line | Suggestion };

/**
 * The written line somebody means by a name, for taking it off.
 *
 * Narrowest rule first, as in `answerTarget`: its key, its ledger item, its
 * name as written, then its name with pack sizes set aside. A line that
 * lapsed is still found, so it can be taken off for good. A name that is only
 * a derived line (a run-out, a planned meal's gap) is refused with that line,
 * because nobody wrote it and it is not removed this way.
 */
export function writtenTarget(account: string, said: string): WrittenTarget {
  const raw = said.trim();
  if (!raw) return { ok: false, why: "No line was named." };
  const want = slug(raw);
  const lower = raw.toLowerCase();
  const core = coreName(raw);
  const entries = readList(account).entries;
  const rules: Array<(e: ListEntry) => boolean> = [
    (e) => e.key === raw || e.key === want,
    (e) => !!e.item && (e.item === raw || e.item === want),
    (e) => e.name.trim().toLowerCase() === lower,
    (e) => core.length > 0 && coreName(e.name) === core,
  ];
  for (const rule of rules) {
    const hits = entries.filter(rule);
    if (hits.length === 1) return { ok: true, entry: hits[0]! };
    if (hits.length > 1) {
      return {
        ok: false,
        why: `"${raw}" could be ${hits.map((e) => `${e.name} [${e.key}]`).join(", ")}. Name one by its key.`,
      };
    }
  }
  const s = shopping(account);
  const same = (x: { key: string; name: string }) =>
    x.key === want || x.name.trim().toLowerCase() === lower || coreName(x.name) === core;
  const derived = s.lines.find(same) ?? s.suggestions.find(same);
  if (derived) {
    return {
      ok: false,
      derived,
      why: `Nobody wrote "${derived.name}" on the list: it is there because it ran out or a planned meal needs it. Answer about it instead (answer: as "skip" for not this trip, "never" for a one-off).`,
    };
  }
  return { ok: false, why: `No written line is "${raw}".` };
}

/**
 * Settle the list against what came home. The receipt is ground truth: written
 * lines it satisfies are removed and "not this trip" skips on those items end.
 * Derived lines settle themselves on the next fold. Returns what is still
 * outstanding so the caller can report the difference.
 */
export function settleAfterPurchase(
  account: string,
  bought: string[],
): { cleared: string[]; outstanding: Line[] } {
  const arrived = new Set(bought.filter(Boolean));
  if (!arrived.size) return { cleared: [], outstanding: shopping(account).lines };

  const stock = fold(account);
  const home = Object.fromEntries(
    [...arrived].flatMap((id) => (stock[id] ? [[id, stock[id]] as const] : [])),
  );
  const before = readList(account).entries;
  const hit = before.filter(
    (e) => arrived.has(e.item ?? "") || arrived.has(e.key) || cameHome(e.name, home),
  );
  if (hit.length)
    removeFromList(
      account,
      hit.map((e) => e.key),
    );
  unskip(account, [...arrived]);

  return {
    cleared: hit.map((e) => e.name),
    outstanding: shopping(account).lines,
  };
}

/**
 * Whether a written line names something that just came home.
 *
 * A line is written in a shopper's words ("trash bags") and a receipt in the
 * store's ("Brandco drawstring trash bags, 90 ct"), and a line with no ledger
 * item has nothing else to be matched by. Strict first: the same name once
 * pack sizes are set aside. Then a line of two words or more that the bought
 * item's name ends with, because a product is named brand first, thing last.
 * One word is never matched that way: "rice" is not "shrimp fried rice".
 */
export function cameHome(line: string, home: Readonly<Record<string, Item>>): boolean {
  const core = coreName(line);
  if (!core) return false;
  if (itemsNamed(line, home).length || itemsNamed(core.replace(/-/g, " "), home).length) {
    return true;
  }
  const want = core.split("-");
  if (want.length < 2) return false;
  const one = (w: string) => w.replace(/s$/, "");
  return Object.values(home).some((it) => {
    const have = coreName(it.name).split("-");
    if (have.length < want.length) return false;
    const end = have.slice(-want.length);
    return want.every((w, i) => one(w) === one(end[i]!));
  });
}

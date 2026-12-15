/**
 * How the dinners went, counted from the journal.
 *
 * The question this answers is the one the redesign was for: when the kitchen
 * puts a dinner forward, is it the dinner they have? Before the journal there
 * was nothing to count it from: a suggestion was a plan, and 151 of 212 plans
 * were dropped with reasons nothing read.
 *
 * Only nights with something on the journal are counted. A night the formula
 * texted is counted as the formula's, so the two can be told apart.
 */

import { type Evening, recorded } from "./evenings.ts";
import type { DishRef, Proposed } from "./journal.ts";
import { proteinOf } from "./variety.ts";

export type Readout = {
  /** Nights with anything on the journal. */
  nights: number;
  /** Nights the kitchen's own choice was put forward (by "edmund"). */
  suggested: number;
  /** Nights only the fallback pick spoke. */
  formula: number;
  /** Suggested nights whose text went out. */
  texted: number;
  /** Suggested nights where anybody answered or said how it ended. */
  heardBack: number;
  /** Of those, nights the first dinner put forward was agreed to or cooked. */
  firstKept: number;
  /** Suggested nights with a no or a change of mind on record. */
  turnedDown: number;
  /** Suggested nights that ended with the standing dinner cooked. */
  cooked: number;
  /** Suggested nights that ended some other way: another dish, out, leftovers. */
  otherwise: number;
  /** Suggested nights nobody said a word about. */
  silent: number;
  /** Main protein of the first dinner put forward each suggested night. */
  proteins: Array<[string, number]>;
};

const same = (a: DishRef | null | undefined, b: DishRef | null | undefined) =>
  !!a &&
  !!b &&
  (a.recipe && b.recipe ? a.recipe === b.recipe : a.name.toLowerCase() === b.name.toLowerCase());

/** Count a run of nights. Pure: give it the nights to count. */
export function dinnerReadout(nights: Evening[]): Readout {
  const out: Readout = {
    nights: 0,
    suggested: 0,
    formula: 0,
    texted: 0,
    heardBack: 0,
    firstKept: 0,
    turnedDown: 0,
    cooked: 0,
    otherwise: 0,
    silent: 0,
    proteins: [],
  };
  const byProtein = new Map<string, number>();
  for (const ev of nights) {
    const mine = ev.proposals.filter((p) => recorded(p));
    const said = ev.answers.filter((a) => recorded(a));
    const ended = ev.outcome && recorded(ev.outcome) ? ev.outcome : null;
    if (!mine.length && !said.length && !ended) continue;
    out.nights++;
    const own = mine.filter((p) => p.by === "edmund");
    const first: Proposed | undefined = own[0];
    if (!first) {
      if (mine.length && mine.every((p) => p.by === "formula")) out.formula++;
      continue;
    }
    out.suggested++;
    const p = proteinOf(first.dish) ?? "not told";
    byProtein.set(p, (byProtein.get(p) ?? 0) + 1);
    if (ev.sent.some((s) => own.some((o) => o.id === s.proposal))) out.texted++;
    const no = said.some((a) => a.verdict !== "yes");
    if (no) out.turnedDown++;
    // Agreed is an answer, with or without their words on record.
    if (!said.length && !ended && !mine.some((p) => p.agreed)) {
      out.silent++;
      continue;
    }
    out.heardBack++;
    const refused = said.some(
      (a) => a.verdict !== "yes" && (a.proposal == null || a.proposal === first.id),
    );
    const yes =
      said.some((a) => a.verdict === "yes" && a.proposal === first.id) ||
      mine.some((p) => p.agreed && same(p.dish, first.dish));
    const made =
      ended?.what === "cooked" && same(ended.dish ?? ev.proposals.at(-1)?.dish, first.dish);
    if (!refused && (yes || made)) out.firstKept++;
    if (ended?.what === "cooked") out.cooked++;
    else if (ended) out.otherwise++;
  }
  out.proteins = [...byProtein.entries()].sort((a, b) => b[1] - a[1]);
  return out;
}

/** The counts as lines, with the sample size said first. */
export function readoutLines(r: Readout): string[] {
  const of = (n: number, d: number) => `${n} of ${d}`;
  return [
    `Nights with anything on the journal: ${r.nights}.`,
    `Dinner chosen by the kitchen: ${r.suggested} night(s); by the fallback pick alone: ${r.formula}.`,
    r.suggested
      ? `Of the kitchen's ${r.suggested}: texted ${r.texted}; somebody answered or said how it ended on ${r.heardBack}; nobody said a word on ${r.silent}.`
      : "Nothing to count yet.",
    r.heardBack
      ? `First dinner put forward was the one agreed to or cooked: ${of(r.firstKept, r.heardBack)} nights heard back from. Turned down or changed: ${r.turnedDown}. Cooked: ${r.cooked}. Ended another way: ${r.otherwise}.`
      : "No night has been heard back from, so nothing can be said about whether the choices land.",
    r.proteins.length
      ? `Main protein of the first choice: ${r.proteins.map(([p, n]) => `${p} ${n}`).join(", ")}.`
      : "",
  ].filter(Boolean);
}

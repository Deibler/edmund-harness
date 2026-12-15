/**
 * Recording a night's dinner: put forward, agreed, cooked or called off.
 *
 * One call does what took five: it names the dish, checks it against the
 * house without refusing it, works out when the text should go, replaces what
 * stood before and keeps the reason, and opens the ledger plan only once
 * somebody has said yes. A suggestion is not a plan. Treating it as one is
 * why 151 of 212 plans were dropped: each change of mind in a chat voided a
 * plan and opened another, and the 68 of those that were only corrections
 * to quantities were the plan tool being used as a scratchpad.
 */

import { eaters, getAccount } from "./accounts.ts";
import { usualTextTime } from "./brief.ts";
import { getRecipe } from "./cookbook.ts";
import {
  DINNER_SRC,
  type Evening,
  type SendTime,
  clockOn,
  clockText,
  eveningOf,
  evenings,
  recorded,
  sendTimeFor,
} from "./evenings.ts";
import { evidence } from "./evidence.ts";
import { isConvenience, onHand } from "./foods.ts";
import { type DishRef, type NewEntry, type Proposed, journal, nightOf } from "./journal.ts";
import { linkNeeds } from "./named.ts";
import { addTo, emptyTotal } from "./nutrition.ts";
import { confirmPlan, cookedRecently, useLines } from "./plans.ts";
import { loadRecipes } from "./recipes.ts";
import { openQuestions, restsUntil, statements } from "./said.ts";
import { GRACE_MIN, dinnersOf, recipeUrl, recipients } from "./schedules.ts";
import { append, fold, live, newPlanId, nowIso, openPlans } from "./store.ts";
import type { Account, Plan, PlanLine } from "./types.ts";
import { mainsInHouse, proteinOf, varietyNotes } from "./variety.ts";

const DAY = 86_400_000;
/** A dinner text is one line: the sender cannot carry a line break. */
const TEXT_MAX = 600;

export type DinnerInput = {
  night?: string | null;
  action: "suggest" | "agreed" | "cooked" | "off";
  dish?: DishRef | null;
  also?: DishRef[];
  why?: string | null;
  lead_minutes?: number | null;
  text?: string | null;
  send_at?: string | null;
  /** What somebody said that changed tonight's dinner, in their words. */
  because?: { who?: string | null; said: string } | null;
  /** off: what they are doing for dinner. */
  what?: "other" | "out" | "leftovers" | "none" | null;
  /** Who is recording it: a member's principal, or "edmund". */
  by: string;
  session?: string | null;
};

type Known = {
  id: string;
  name: string;
  minutes: number | null;
  needs: Array<[string, number | null]>;
};

/** The recipe an id names: the written page first, then the catalog card. */
function recipeOf(account: string, id: string): Known | null {
  const book = getRecipe(account, id);
  if (book) return { id: book.id, name: book.name, minutes: book.minutes, needs: book.needs };
  const card = loadRecipes(account).recipes.find((r) => r.id === id);
  if (!card) return null;
  // A written recipe is read with the house's ids; a catalog card is given them here.
  const needs = linkNeeds(card.needs, fold(account)).needs;
  return { id: card.id, name: card.name, minutes: card.minutes, needs };
}

/** What the house says about a dish's ingredients. Reported, never a refusal. */
function houseCheck(account: string, needs: Known["needs"], now: Date) {
  const items = fold(account);
  const doubt = new Map(
    evidence(account, { now: now.getTime() })
      .filter((e) => e.estimate === "unsure" || e.estimate === "doubtful")
      .map((e) => [e.item.id, e.item.name]),
  );
  const lacks: string[] = [];
  const ask: string[] = [];
  for (const [slug] of needs) {
    if (!onHand(items, slug)) lacks.push(items[slug]?.name ?? slug.replace(/-/g, " "));
    else if (doubt.has(slug)) ask.push(doubt.get(slug)!);
  }
  return { lacks, ask };
}

/** Open the ledger plan for an agreed dish, from the ingredients the ledger has. */
function openPlan(
  account: string,
  meal: string,
  night: string,
  needs: Known["needs"],
  session: string | null,
  now: Date,
): Plan | null {
  const items = fold(account);
  const lines: PlanLine[] = [];
  const totals = emptyTotal();
  for (const [slug, qty] of needs) {
    const it = items[slug];
    if (!it || it.gone) continue;
    lines.push({
      item: it.id,
      name: it.name,
      qty,
      unit: it.unit,
      have: it.qty,
      short: qty !== null && it.qty !== null && it.qty < qty,
    });
    addTo(totals, it.id, qty, it.cat, it.unit, it.unit);
  }
  if (!lines.length) return null;
  const plan: Plan = {
    id: newPlanId(),
    meal,
    when: night === nightOf(now) ? "tonight" : night,
    lines,
    created: nowIso(),
    kcal: Math.round(totals.kcal),
    by: session,
  };
  append(account, [{ op: "plan", item: null, plan, why: meal, src: "plan" }]);
  return plan;
}

/** Drop the plan a recorded proposal opened, if it is still open. */
function dropPlan(account: string, p: Proposed | null, why: string): boolean {
  if (!p?.plan || !recorded(p) || !openPlans(account)[p.plan]) return false;
  append(account, [{ op: "plan_void", item: null, plan_id: p.plan, why, src: DINNER_SRC }]);
  return true;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const names = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** The two weeks of nights before one, for the variety check. */
function nightsBefore(account: string, acct: Account, night: string) {
  const since = nightOf(new Date(new Date(`${night}T12:00:00`).getTime() - 14 * DAY));
  return [...evenings(account, { acct }).values()].filter(
    (e) => e.night < night && e.night >= since,
  );
}

/** Who the night's text goes to: the standing text's people, else everyone who eats here. */
export function textRecipients(acct: Account): Array<{ principal: string; label: string }> {
  const d = dinnersOf(acct).find((x) => x.on && x.meal === "dinner");
  const to = d ? recipients(d, acct) : [];
  return to.length ? to : eaters(acct);
}

export type DinnerResult = { text: string; isError: boolean };
const fail = (text: string): DinnerResult => ({ text, isError: true });

/**
 * Whether the dish's main is in the house, said at the moment of choosing. A
 * dinner built on a protein the ledger has none of starts with a shop, and
 * whoever is choosing should know that before the text goes out; nothing is
 * refused, because they may have bought it an hour ago.
 */
function mainNote(account: string, dish: DishRef, now: Date): string {
  const p = proteinOf(dish);
  if (!p || p === "meatless" || p === "other") return "";
  const ev = evidence(account, { now: now.getTime() }).filter((e) => !isConvenience(e.item));
  const doubt = (e: (typeof ev)[number]) => e.estimate === "unsure" || e.estimate === "doubtful";
  const sure = mainsInHouse(ev.filter((e) => !doubt(e)).map((e) => e.item));
  if (sure.some(([q]) => q === p)) return "";
  const ask = mainsInHouse(ev.filter(doubt).map((e) => e.item)).find(([q]) => q === p);
  if (ask) {
    return `House: the only ${p} on the ledger is something to ask about first (${ask[1].slice(0, 3).join(", ")}).`;
  }
  const have = sure.map(([q]) => q);
  return `House: no ${p} is on the ledger, so this dinner starts with a shop for its main.${have.length ? ` Mains in the house now: ${have.join(", ")}.` : ""}`;
}

/**
 * Record one step of a night's dinner and say what follows from it.
 *
 * Every answer ends with what the kitchen still has to ask, because the two
 * questions that shape a dinner text (when they eat, what they are aiming
 * for) are only ever answered in a conversation about dinner.
 */
/**
 * A dinner that takes longer than this is a long one: 12 of the 69 dinner
 * texts up to 2026-12-15 were for dishes over 90 minutes, all sent at 3:00.
 */
export const LONG_LEAD_MIN = 90;

/**
 * The line that ends every answer: what is still to ask, when it fits. A
 * question put to them lately with no answer is resting and is left out, so
 * the same question is not tacked onto every dinner text.
 */
export function stillToAsk(account: string, now = new Date()): string {
  const acct = getAccount(account);
  if (!acct) return "";
  const open = openQuestions(account, acct, { now }).filter((q) => !restsUntil(q, now));
  return open.length
    ? `Still to ask them, when it fits: ${open
        .slice(0, 2)
        .map((q) => q.question)
        .join(" ")}`
    : "";
}

export function recordDinner(account: string, input: DinnerInput, now = new Date()): DinnerResult {
  const acct = getAccount(account);
  if (!acct) return fail(`No household "${account}".`);
  const night = input.night ?? nightOf(now);
  if (!clockOn(night, "12:00")) return fail(`night is a date, YYYY-MM-DD, not "${night}".`);
  const ev = eveningOf(account, night, acct);
  const label = night === nightOf(now) ? "tonight" : night;
  const stamp = nowIso();
  const tail = () => stillToAsk(account, now);

  if (input.action === "off") {
    if (!input.what) return fail('off needs what: "out", "other", "leftovers" or "none".');
    const dropped = dropPlan(
      account,
      ev.current,
      input.because?.said ?? `dinner is off: ${input.what}`,
    );
    journal(
      account,
      [
        {
          kind: "outcome",
          night,
          what: input.what,
          dish: input.dish?.name ? input.dish : null,
          who: input.because?.who ?? null,
          said: input.because?.said ?? null,
        },
      ],
      stamp,
    );
    return {
      isError: false,
      text: [
        `Recorded for ${label}: ${input.what === "out" ? "they are eating out" : input.what === "leftovers" ? "leftovers" : input.what === "none" ? "no dinner to plan" : "they are making something else"}. No dinner text will go out.`,
        dropped ? "The plan that was open for it is dropped; nothing came off the shelves." : "",
        tail(),
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  if (input.action === "cooked") return cooked(account, acct, ev, input, label, stamp, tail);

  // suggest, agreed
  const d = input.dish;
  if (!d?.name?.trim())
    return fail("Name the dish: dish.name, and dish.recipe when it has a page.");
  const known = d.recipe ? recipeOf(account, d.recipe) : null;
  if (d.recipe && !known) {
    return fail(
      `No recipe "${d.recipe}". Use an id from kitchen_brief, write the dish first with kitchen_recipe_save, or leave recipe out to record the dinner by name only.`,
    );
  }
  const dish: DishRef = { ...d, name: oneLine(d.name), recipe: known?.id ?? null };
  const needs = known?.needs ?? [];
  const house = houseCheck(account, needs, now);
  const lead = input.lead_minutes ?? known?.minutes ?? null;
  const url = known ? recipeUrl(acct, known.id) : null;
  const agreed = input.action === "agreed";

  let message = input.text ? oneLine(input.text) : null;
  if (message && url && !message.includes(url)) message = `${message} ${url}`;
  if (message && message.length > TEXT_MAX) {
    return fail(
      `The text is ${message.length} characters; keep it under ${TEXT_MAX}. It is one line in a thread.`,
    );
  }
  const send: SendTime = sendTimeFor({
    night,
    usual: usualTextTime(acct, night),
    eat: acct.schedule?.dinner ?? null,
    lead,
    now,
    override: input.send_at ?? null,
  });
  if (input.send_at && !clockOn(night, input.send_at)) {
    return fail(`send_at is a 24-hour time like "12:30", not "${input.send_at}".`);
  }
  const sendAt = !agreed && message && send.at ? send.at.toISOString() : null;

  const was = ev.current;
  // Saying yes to the dinner that stands is a yes, not a change of mind.
  const sameAsWas =
    !!was &&
    (dish.recipe && was.dish.recipe
      ? dish.recipe === was.dish.recipe
      : dish.name.toLowerCase() === was.dish.name.toLowerCase());
  const entries: NewEntry[] = [];
  if (input.because?.said?.trim()) {
    entries.push({
      kind: "answer",
      night,
      who: input.because.who ?? null,
      said: oneLine(input.because.said),
      verdict: agreed && (!was || sameAsWas) ? "yes" : "change",
      proposal: was?.id ?? null,
    });
  }
  const replaced = dropPlan(account, was, input.because?.said ?? `replaced by ${dish.name}`);
  const plan = agreed
    ? openPlan(account, known?.name ?? dish.name, night, needs, input.session ?? null, now)
    : null;
  entries.push({
    kind: "proposed",
    night,
    dish,
    by: input.by,
    why: input.why ? oneLine(input.why) : null,
    ...(input.also?.length
      ? { also: input.also.map((a) => ({ ...a, name: oneLine(a.name) })) }
      : {}),
    lead,
    text: agreed ? null : message,
    sendAt,
    ...(agreed ? { agreed: true } : {}),
    plan: plan?.id ?? null,
    session: input.session ?? null,
  });
  journal(account, entries, stamp);

  const to = names(textRecipients(acct).map((p) => p.label));
  // When the plain line would go for a dinner with no message, if it still can.
  const usualAt = clockOn(night, usualTextTime(acct, night));
  const plainAt =
    usualAt && now.getTime() <= usualAt.getTime() + GRACE_MIN * 60_000 ? usualAt : null;
  const textLine = agreed
    ? "They have agreed to it, so no dinner text goes out."
    : !message
      ? plainAt
        ? `You gave no text, so tell them here. If it still stands at ${clockText(plainAt)} and nobody has agreed to it, ${to} get one plain line naming it${url ? " with its page link" : ""}.`
        : "You gave no text, so nothing will be sent: they hear about it only from you."
      : !send.at
        ? `Nothing will be sent: ${send.basis}. Tell them here, or pass send_at.`
        : `The text goes to ${to} at ${clockText(send.at)} (${send.basis}).`;
  const eatAt = clockOn(night, acct.schedule?.dinner);
  const timing = [
    send.startBy
      ? `It has to be started by ${clockText(send.startBy)} to be on the table at ${clockText(eatAt!)}.`
      : "",
    send.landsLate
      ? `Started now it would be ready about ${clockText(send.landsLate)}, later than the ${clockText(eatAt!)} they asked for.`
      : "",
    // With no eat time the text cannot be timed back from it. Say what that
    // means for a long dinner, so whoever recorded it can move the text. A
    // dinner recorded with no message still gets the plain line at that time.
    !eatAt && !agreed && send.at && !input.send_at && lead && lead > LONG_LEAD_MIN
      ? `No eat time is on record, so this text was not moved earlier. Sent at ${clockText(send.at)} and started at once, it is on the table about ${clockText(new Date(send.at.getTime() + lead * 60_000))}. If that is too late for them, record it again with send_at (24-hour, today) early enough to start it, or put forward a quicker dinner.`
      : "",
  ].filter(Boolean);
  const goals = statements(account, { now }).filter((s) => s.topic === "goal");
  const grams =
    dish.protein_g || dish.kcal
      ? `You put it at ${[dish.protein_g ? `${Math.round(dish.protein_g)} g protein` : "", dish.kcal ? `${Math.round(dish.kcal)} kcal` : ""].filter(Boolean).join(" and ")} a serving.`
      : "No protein or calories recorded for it.";
  const variety = varietyNotes(dish, nightsBefore(account, acct, night), input.also ?? []);

  return {
    isError: false,
    text: [
      `Recorded for ${label}: ${dish.name}${agreed ? " (agreed)" : ""}.${was && !sameAsWas ? ` It replaces ${was.dish.name}${replaced ? ", whose plan is dropped" : ""}.` : ""}`,
      textLine,
      ...timing,
      url ? `Page: ${url}` : "It has no recipe page, so there is no link to send.",
      plan
        ? `Plan ${plan.id} is open with ${plan.lines.length} ingredient${plan.lines.length === 1 ? "" : "s"}; nothing comes off the shelves until somebody says it was cooked (action:"cooked").`
        : agreed
          ? "No plan was opened: none of it is on the ledger, so there is nothing to take off the shelves."
          : "",
      house.lacks.length
        ? `The ledger has none of: ${house.lacks.join(", ")}. Another brand of one may be in the house under its own name, so check the house list before telling them to buy any of it.`
        : "",
      house.ask.length ? `Ask before relying on: ${house.ask.join(", ")}.` : "",
      mainNote(account, dish, now),
      ...variety.map((v) => `Variety: ${v}`),
      goals.length ? `Their goal: "${goals.at(-1)!.text}". ${grams}` : "",
      tail(),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

function cooked(
  account: string,
  acct: Account,
  ev: Evening,
  input: DinnerInput,
  label: string,
  stamp: string,
  tail: () => string,
): DinnerResult {
  const standing = ev.current ?? ev.proposals.at(-1) ?? null;
  const named = input.dish?.name?.trim() ? input.dish : null;
  const sameAsStanding =
    !!standing &&
    (!named ||
      (named.recipe ? named.recipe === standing.dish.recipe : named.name === standing.dish.name));
  const dish: DishRef | null = sameAsStanding ? standing!.dish : named;
  if (!dish) {
    return fail(
      `Nothing is on record for ${label}. Say what they made: dish.name, and dish.recipe when it has a page.`,
    );
  }
  const known = dish.recipe ? recipeOf(account, dish.recipe) : null;
  if (named?.recipe && !known) return fail(`No recipe "${named.recipe}".`);

  let shelves: string;
  const plan = sameAsStanding && standing!.plan ? openPlans(account)[standing!.plan] : undefined;
  if (plan) {
    shelves = confirmPlan(account, standing!.plan!, plan).summary;
  } else if (known?.needs.length) {
    const meal = known.name;
    const already = cookedRecently(account, meal);
    const stock = new Set(live(account).map((i) => i.id));
    const used = known.needs.filter(([slug]) => stock.has(slug));
    if (already) {
      shelves = `it already came off the shelves at ${already.at}, so nothing more was taken`;
    } else if (!used.length) {
      shelves = "nothing it needs is on the ledger, so nothing came off the shelves";
    } else {
      append(
        account,
        useLines(
          account,
          used.map(([slug, qty]) => ({ item: slug, qty })),
          meal,
        ),
      );
      shelves = `${used.length} item${used.length === 1 ? "" : "s"} came off the shelves`;
    }
  } else {
    shelves =
      "it has no ingredient list, so nothing came off the shelves; record what ran out with kitchen_record";
  }
  if (!sameAsStanding) dropPlan(account, standing, `they made ${dish.name} instead`);
  journal(
    account,
    [
      {
        kind: "outcome",
        night: ev.night,
        what: sameAsStanding ? "cooked" : "other",
        dish,
        who: input.because?.who ?? null,
        said: input.because?.said ?? null,
      },
    ],
    stamp,
  );
  return {
    isError: false,
    text: [
      `Recorded for ${label}: they made ${dish.name}${sameAsStanding ? "" : standing ? `, not ${standing.dish.name}` : ""}; ${shelves}.`,
      tail(),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

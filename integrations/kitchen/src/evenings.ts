/**
 * One night's dinner, start to finish: what was put forward, what went out,
 * what was said back and how it ended.
 *
 * Nothing kept this before 2026-12-15. A dinner text was a `{day, recipe}`
 * pair in the registry, fourteen kept, with no record of what became of it:
 * 3 of 69 were cooked that day and nothing in the kitchen could know. A
 * dinner talked over in a chat was a ledger plan, dropped and reopened for
 * every change of mind, with the person's reason in a field nothing read.
 *
 * A night is folded from three sources, so its history starts on the first
 * day and not on the day the journal did:
 *
 *   - the journal (`journal.ts`), which is the record from here on;
 *   - ledger plans the journal does not account for, as proposals, with the
 *     reason each was dropped as what was said back;
 *   - the standing text's own picks, as proposals the formula made.
 *
 * A plan carries no night of its own (its `when` is prose), so a derived
 * proposal is filed under the day the plan was written. That is right for a
 * dinner planned in the afternoon and wrong for one planned days ahead, which
 * is why the journal records the night and this does not guess harder.
 */

import { loadCookbook } from "./cookbook.ts";
import {
  type Answer,
  type DishRef,
  type JournalEntry,
  type Outcome,
  type Proposed,
  type Sent,
  nightOf,
  readJournal,
} from "./journal.ts";
import { loadRecipes } from "./recipes.ts";
import { droppedBatches, readLog, slug } from "./store.ts";
import type { Account, KitchenEvent } from "./types.ts";

export type Evening = {
  night: string;
  /** Every dinner put forward for the night, oldest first. */
  proposals: Proposed[];
  /** The proposal that stands, or null once it was turned down or the night was settled. */
  current: Proposed | null;
  /** Who was sent a night's text, one receipt a person. */
  sent: Sent[];
  /** Receipts taken back because the send failed, oldest first. */
  unsent: Sent[];
  answers: Answer[];
  outcome: Outcome | null;
};

/** Categories that are not a night's dinner. A plan for cookies is not an evening. */
const NOT_DINNER = new Set(["dessert", "baking", "drink", "snack", "breakfast", "side"]);

type Known = { id: string; name: string; cat: string };

function knownDishes(account: string): Map<string, Known> {
  const out = new Map<string, Known>();
  const put = (r: Known) => {
    out.set(r.id, r);
    out.set(slug(r.name), r);
  };
  for (const r of loadRecipes(account).recipes) put({ id: r.id, name: r.name, cat: r.cat });
  for (const r of loadCookbook(account)) put({ id: r.id, name: r.name, cat: r.cat });
  return out;
}

/**
 * The recipe a typed meal name is. Exact first; then the longest recipe name
 * the typed one extends on a word boundary, because a plan is usually named
 * with what was changed tonight ("... (no yogurt, parmesan sauce)").
 */
function dishOf(known: Map<string, Known>, meal: string): DishRef & { cat?: string } {
  const key = slug(meal);
  let hit = known.get(key);
  if (!hit) {
    let best = "";
    for (const k of known.keys()) {
      if (k.length > best.length && key.startsWith(`${k}-`)) best = k;
    }
    // A one-word recipe name ("chili") would claim every dish that starts with it.
    if (best.includes("-")) hit = known.get(best);
  }
  return hit ? { recipe: hit.id, name: meal, cat: hit.cat } : { name: meal };
}

/**
 * The source the dinner tool stamps on a plan it drops itself. Its own drop is
 * already on the journal (the answer, the dinner that replaced it), so it is
 * not read back as how the night ended.
 */
export const DINNER_SRC = "dinner";

/**
 * Whether an entry was recorded as one, and not read out of a plan or a pick.
 * How a recorded dinner's own plan ended (`cooked:`, `dropped:`) counts as
 * recorded: it is the end of a dinner the journal holds.
 */
export function recorded(p: { id: string }): boolean {
  return !/^(plan|pick|picksent|void|done):/.test(p.id);
}

/**
 * Proposals, answers and outcomes read out of the ledger's plans, for every
 * plan no journal entry names. A plan that was dropped and at once reopened
 * for the same dish is a correction to its quantities, and says nothing about
 * what anybody wanted, so its reason is left out.
 */
function fromPlans(
  events: KitchenEvent[],
  known: Map<string, Known>,
  claimed: Map<string, Proposed>,
  settled: Outcome[],
): JournalEntry[] {
  const dropped = droppedBatches(events);
  const live = events.filter((e) => e.op !== "undo" && !dropped.has(e.batch));
  const plans = live.filter((e) => e.op === "plan" && e.plan && !claimed.has(e.plan.id));
  const nightOfPlan = new Map(plans.map((e) => [e.plan!.id, nightOf(new Date(e.ts))]));
  const out: JournalEntry[] = [];

  for (let i = 0; i < plans.length; i++) {
    const e = plans[i]!;
    const p = e.plan!;
    const dish = dishOf(known, p.meal);
    if (dish.cat && NOT_DINNER.has(dish.cat)) {
      nightOfPlan.delete(p.id);
      continue;
    }
    out.push({
      id: `plan:${p.id}`,
      ts: e.ts,
      kind: "proposed",
      night: nightOfPlan.get(p.id)!,
      dish: { recipe: dish.recipe ?? null, name: dish.name },
      by: "edmund",
      // A plan is opened when somebody has chosen the dish (the site's Make
      // button, a request in a chat). For a dish known to be a dinner that is
      // the night's dinner agreed; for anything else it may be cookies.
      ...(dish.cat === "dinner" ? { agreed: true } : {}),
      plan: p.id,
      session: p.by ?? null,
    });
  }

  // A plan a recorded dinner opened is closed from more places than the
  // dinner tool: the "we made it" button on its page, the follow-up after a
  // meal, the older resolve tool. Each writes the ledger only, so how the
  // night ended is read from there unless the journal says so itself.
  const every = live.filter((e) => e.op === "plan" && e.plan);
  const mealById = new Map(every.map((e) => [e.plan!.id, slug(e.plan!.meal)]));
  for (const e of live) {
    const claim = e.plan_id ? claimed.get(e.plan_id) : undefined;
    if (!claim || !e.plan_id) continue;
    // The journal's own word on the night, given after this dinner was recorded, stands.
    if (settled.some((o) => o.night === claim.night && o.ts >= claim.ts)) continue;
    if (e.op === "plan_done") {
      out.push({
        id: `cooked:${e.plan_id}`,
        ts: e.ts,
        kind: "outcome",
        night: claim.night,
        what: "cooked",
        dish: claim.dish,
      });
    } else if (e.op === "plan_void" && e.src !== DINNER_SRC) {
      // Dropped and at once reopened for the same dish: a correction to its quantities.
      const meal = mealById.get(e.plan_id);
      const reopened = every.some(
        (x) =>
          x.plan!.id !== e.plan_id &&
          x.ts >= e.ts &&
          nightOf(new Date(x.ts)) === claim.night &&
          mealById.get(x.plan!.id) === meal,
      );
      if (reopened) continue;
      const why = (e.why ?? "").trim();
      out.push({
        id: `dropped:${e.plan_id}`,
        ts: e.ts,
        kind: "outcome",
        night: claim.night,
        what: "other",
        dish: null,
        said: why && why !== "never made" ? why : null,
      });
    }
  }

  const mealOf = new Map(plans.map((e) => [e.plan!.id, slug(e.plan!.meal)]));
  for (const e of live) {
    const night = e.plan_id ? nightOfPlan.get(e.plan_id) : undefined;
    if (!night || !e.plan_id) continue;
    if (e.op === "plan_done") {
      const meal = plans.find((x) => x.plan!.id === e.plan_id)!.plan!.meal;
      const dish = dishOf(known, meal);
      out.push({
        id: `done:${e.plan_id}`,
        ts: e.ts,
        kind: "outcome",
        night,
        what: "cooked",
        dish: { recipe: dish.recipe ?? null, name: dish.name },
      });
    } else if (e.op === "plan_void") {
      const why = (e.why ?? "").trim();
      const next = plans.find((x) => x.ts >= e.ts && nightOfPlan.get(x.plan!.id) === night);
      const sameDish = !!next && mealOf.get(next.plan!.id) === mealOf.get(e.plan_id);
      out.push({
        id: `void:${e.plan_id}`,
        ts: e.ts,
        kind: "answer",
        night,
        said: sameDish || why === "never made" ? "" : why,
        verdict: "change",
        proposal: `plan:${e.plan_id}`,
      });
    }
  }
  return out;
}

/** The standing text's remembered picks, as proposals the formula made and sent. */
function fromPicks(acct: Account | null, known: Map<string, Known>, have: Set<string>) {
  const out: JournalEntry[] = [];
  for (const d of acct?.dinners ?? []) {
    const [h, m] = String(d.at ?? "15:00")
      .split(":")
      .map(Number) as [number, number];
    for (const p of d.picks ?? []) {
      if (have.has(p.day)) continue;
      const at = new Date(`${p.day}T00:00:00`);
      at.setHours(h, m, 0, 0);
      const ts = at.toISOString();
      const name = known.get(p.recipe)?.name ?? p.recipe.replace(/-/g, " ");
      out.push(
        {
          id: `pick:${p.day}`,
          ts,
          kind: "proposed",
          night: p.day,
          dish: { recipe: p.recipe, name },
          by: "formula",
        },
        {
          id: `picksent:${p.day}`,
          ts,
          kind: "sent",
          night: p.day,
          proposal: `pick:${p.day}`,
          to: [],
        },
      );
    }
  }
  return out;
}

/**
 * Every night the kitchen knows anything about, oldest first.
 *
 * `current` is the last proposal of a night, and only while it stands: a "no"
 * or a change of mind that names it, or an outcome recorded after it, ends it.
 */
export function evenings(
  account: string,
  opts: { acct?: Account | null; entries?: JournalEntry[]; events?: KitchenEvent[] } = {},
): Map<string, Evening> {
  const entries = opts.entries ?? readJournal(account);
  const known = knownDishes(account);
  const claimed = new Map(
    entries.flatMap((e) => (e.kind === "proposed" && e.plan ? [[e.plan, e] as const] : [])),
  );
  const settled = entries.filter((e): e is Outcome => e.kind === "outcome");
  const formulaNights = new Set(
    entries.flatMap((e) => (e.kind === "proposed" && e.by === "formula" ? [e.night] : [])),
  );
  const all = [
    ...entries,
    ...fromPlans(opts.events ?? readLog(account), known, claimed, settled),
    ...fromPicks(opts.acct ?? null, known, formulaNights),
  ].sort((a, b) => a.ts.localeCompare(b.ts));

  const gone = new Set(entries.flatMap((e) => (e.kind === "withdrawn" ? [e.target] : [])));
  const nights = new Map<string, Evening>();
  const get = (night: string) => {
    let ev = nights.get(night);
    if (!ev) {
      ev = {
        night,
        proposals: [],
        current: null,
        sent: [],
        unsent: [],
        answers: [],
        outcome: null,
      };
      nights.set(night, ev);
    }
    return ev;
  };
  // Read in order, so two entries written in the same second keep the order
  // they were written in: a "no" and the dinner that replaces it are one call.
  for (const e of all) {
    if (e.kind === "proposed") {
      const ev = get(e.night);
      ev.proposals.push(e);
      ev.current = e;
      // A dinner recorded after the night was settled reopens it. One read out
      // of a plan does not: a plan for dessert follows a cooked dinner.
      if (ev.outcome && recorded(e)) ev.outcome = null;
      else if (ev.outcome) ev.current = null;
    } else if (e.kind === "sent") {
      const ev = get(e.night);
      // A receipt is written before its send and taken back when the send fails.
      if (gone.has(e.id)) ev.unsent.push(e);
      else ev.sent.push(e);
    } else if (e.kind === "answer") {
      const ev = get(e.night);
      ev.answers.push(e);
      if (e.verdict !== "yes" && (e.proposal == null || e.proposal === ev.current?.id)) {
        ev.current = null;
      }
    } else if (e.kind === "outcome") {
      const ev = get(e.night);
      ev.outcome = e;
      ev.current = null;
    }
  }
  return new Map([...nights.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

/** The night's record, or an empty one. */
export function eveningOf(account: string, night: string, acct?: Account | null): Evening {
  return (
    evenings(account, { acct: acct ?? null }).get(night) ?? {
      night,
      proposals: [],
      current: null,
      sent: [],
      unsent: [],
      answers: [],
      outcome: null,
    }
  );
}

/* ── when the text goes out ──────────────────────────────────────────────── */

/** How long before the cook has to start that the text should land. */
export const HEADS_UP_MIN = 15;
/** No dinner text before this, whatever the dish needs. */
export const EARLIEST_SEND = "08:00";

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** A clock time on a night, as a Date in local time. Null when it is not a time. */
export function clockOn(night: string, hhmm: string | null | undefined): Date | null {
  const m = HHMM.exec((hhmm ?? "").trim());
  if (!m) return null;
  const d = new Date(`${night}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return d;
}

/** "3:00 pm". */
export function clockText(d: Date): string {
  const h = d.getHours();
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

export type SendTime = {
  /** When the text goes out, or null when nothing will be sent. */
  at: Date | null;
  /** When the cook has to start for the dish to be on the table in time. */
  startBy: Date | null;
  /** When it would be on the table if started now, when that is past their time. */
  landsLate: Date | null;
  /** One sentence saying how `at` was reached. */
  basis: string;
};

/**
 * When a night's dinner text should go out.
 *
 * The household's usual time, unless the dish has to be started before then:
 * a text at 3:00 for a dinner that takes six hours is a text nobody can use.
 * 12 of 69 texts up to 2026-12-15 were for dishes over 90 minutes, sent at
 * the one fixed time, and the answer then was to stop suggesting slow-cooker
 * dinners at all. Never before `EARLIEST_SEND`, and never in the past.
 *
 * With no eat time on record the start cannot be worked out, so the usual
 * time stands and `basis` says what is missing.
 */
export function sendTimeFor(o: {
  night: string;
  /** The standing text's own time on a night it covers, else null. */
  usual: string | null;
  /** When they want dinner on the table, "HH:MM". */
  eat: string | null;
  /** Minutes from the cook's first step to the table. */
  lead: number | null;
  now: Date;
  /** A time somebody asked for. Wins over everything but the clock. */
  override?: string | null;
}): SendTime {
  const eatAt = clockOn(o.night, o.eat);
  const lead = o.lead && o.lead > 0 ? o.lead : null;
  const startBy = eatAt && lead ? new Date(eatAt.getTime() - lead * 60_000) : null;
  const landsLate =
    eatAt && lead && o.now.getTime() + lead * 60_000 > eatAt.getTime()
      ? new Date(o.now.getTime() + lead * 60_000)
      : null;
  const notPast = (d: Date) => (d.getTime() < o.now.getTime() ? new Date(o.now) : d);

  const asked = clockOn(o.night, o.override);
  if (asked) {
    return { at: notPast(asked), startBy, landsLate, basis: "the time you gave" };
  }
  const usual = clockOn(o.night, o.usual);
  if (!usual) {
    return {
      at: null,
      startBy,
      landsLate,
      basis: "this is not a night they get a dinner text, so nothing is sent",
    };
  }
  if (!startBy) {
    const missing = !eatAt ? "no eat time is on record" : "the dish has no time on it";
    return { at: notPast(usual), startBy, landsLate, basis: `their usual time; ${missing}` };
  }
  const needed = new Date(startBy.getTime() - HEADS_UP_MIN * 60_000);
  if (needed.getTime() >= usual.getTime()) {
    return { at: notPast(usual), startBy, landsLate, basis: "their usual time" };
  }
  const floor = clockOn(o.night, EARLIEST_SEND)!;
  const at = needed.getTime() < floor.getTime() ? floor : needed;
  return {
    at: notPast(at),
    startBy,
    landsLate,
    basis: `earlier than usual, because it has to be started by ${clockText(startBy)}`,
  };
}

/**
 * The proposal whose text is due now, if any: it stands, it has a message
 * nobody has agreed away, and its time came within the last `graceMin`
 * minutes. A machine that slept through the window sends nothing.
 *
 * A text timed earlier than the household's `usual` time has a second window
 * there, so a noon text the machine slept through still arrives at the hour
 * they expect one. Delivery is per person, so whoever had it at noon is not
 * sent it again.
 */
export function textDue(
  ev: Evening | undefined,
  now: Date,
  graceMin: number,
  usual: string | null = null,
): Proposed | null {
  const p = ev?.current;
  if (!ev || !p || !p.text?.trim() || p.agreed || !p.sendAt) return null;
  const open = (from: number) => {
    const late = (now.getTime() - from) / 60_000;
    return late >= 0 && late <= graceMin;
  };
  const own = Date.parse(p.sendAt);
  if (open(own)) return p;
  const again = usual ? clockOn(ev.night, usual) : null;
  return again && again.getTime() > own && open(again.getTime()) ? p : null;
}

/**
 * A dinner put forward with no message of its own, still standing when the
 * household's usual text time comes: they are told in one plain line.
 *
 * Without this, a dinner recorded with no text in a turn that messages nobody
 * (the morning plan) would keep the standing text quiet and say nothing, and
 * the household would hear about dinner from no one. A dinner mentioned in a
 * chat and left unanswered reaches the other person the same way.
 */
export function plainDue(
  ev: Evening | undefined,
  usual: string | null,
  now: Date,
  graceMin: number,
): Proposed | null {
  const p = ev?.current;
  if (!ev || !p || !recorded(p) || p.by === "formula" || p.agreed || p.text?.trim()) return null;
  const at = usual ? clockOn(ev.night, usual) : null;
  if (!at) return null;
  const late = (now.getTime() - at.getTime()) / 60_000;
  return late >= 0 && late <= graceMin ? p : null;
}

/** Who has already had a proposal's text. */
export function reached(ev: Evening, proposal: string): Set<string> {
  return new Set(ev.sent.filter((s) => s.proposal === proposal).flatMap((s) => s.to));
}

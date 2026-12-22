/**
 * Everything needed to decide one night's dinner, in one read.
 *
 * Deciding a dinner used to take a status call, an inventory call, a cookbook
 * call and a plan that was refused and reopened, and the things that decide
 * it were in none of them: what was suggested this week and what became of
 * it, what was turned down and in whose words, what the household has said
 * it wants, and what nobody has asked them yet.
 *
 * This is text for a model, so it names things the way a person would and
 * says how sure the kitchen is. A receipt proves something was bought. It
 * does not prove any is left, and the house list says which is which.
 */

import { eaters } from "./accounts.ts";
import { type Evening, clockOn, clockText, evenings, recorded } from "./evenings.ts";
import { type Evidence, evidence } from "./evidence.ts";
import { isConvenience } from "./foods.ts";
import { dayKey, meals } from "./insights.ts";
import { type JournalEntry, nightOf, readJournal } from "./journal.ts";
import { lastMade, madeIndex } from "./made.ts";
import { moodFor, readWeather } from "./mood.ts";
import { loadProfiles } from "./profile.ts";
import { METHOD_LABEL, type Method, cookable, menu, methodOf } from "./recipes.ts";
import { type Question, openQuestions, restsUntil, statements } from "./said.ts";
import { DAY_NAME, clock, dinnersOf, recipients } from "./schedules.ts";
import { spiceLines, spiceUse } from "./spices.ts";
import { fold } from "./store.ts";
import type { Account } from "./types.ts";
import { houseVarietyLines, mainsInHouse, served, tally, tallyLines } from "./variety.ts";

/** Nights of history shown. Two weeks is the window a repeat is felt in. */
const NIGHTS_SHOWN = 14;
/** Recipes listed. Their whole range of dinners while it is this small, the best-placed after. */
const RECIPES_SHOWN = 60;
/** Questions shown at once. One is asked at a time; these are the ones worth it. */
const QUESTIONS_SHOWN = 3;

const DAY = 86_400_000;
const SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const dayLabel = (night: string) => {
  const d = new Date(`${night}T12:00:00`);
  return `${SHORT[d.getDay()]} ${d.getMonth() + 1}-${String(d.getDate()).padStart(2, "0")}`;
};
/** Long enough for a standing instruction to be read whole. */
const WHOLE = 600;
const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const quote = (s: string, n = 140) => `"${clip(s.replace(/\s+/g, " ").trim(), n)}"`;
const methodWord = (m: string) => (METHOD_LABEL[m as Method] ?? m).toLowerCase();
const list = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** The name a principal goes by in this household. */
export function nameOf(acct: Account, who: string | null | undefined): string | null {
  if (!who) return null;
  if (who === "edmund") return "you";
  if (who === "formula") return "the automatic pick";
  return acct.people?.[who] ?? who;
}

/** The standing dinner text, as one line, and whether it covers a given night. */
function textLine(acct: Account, night: string): { line: string; usual: string | null } {
  const d = dinnersOf(acct).find((x) => x.on && x.meal === "dinner");
  if (!d) return { line: "They get no standing dinner text.", usual: null };
  const to = list(recipients(d, acct).map((p) => p.label));
  const days = d.days.length ? d.days.map((n) => DAY_NAME[n]).join(", ") : "every day";
  const weekday = new Date(`${night}T12:00:00`).getDay();
  const covers = !d.days.length || d.days.includes(weekday);
  return {
    line: `They get a dinner text on ${days}, usually at ${clock(d.at)}, to ${to}. ${covers ? "Tonight is one of those nights." : "Tonight is not one of those nights."}`,
    usual: covers ? d.at : null,
  };
}

/** The standing text's time on a night it covers, else null. */
export function usualTextTime(acct: Account, night: string): string | null {
  return textLine(acct, night).usual;
}

function tonightLines(acct: Account, ev: Evening | undefined): string[] {
  if (!ev || (!ev.proposals.length && !ev.outcome && !ev.answers.length)) {
    return ["Nothing is recorded for tonight yet."];
  }
  const out: string[] = [];
  for (const p of ev.proposals) {
    const stands = ev.current?.id === p.id;
    const sent = ev.sent.some((s) => s.proposal === p.id);
    const when = p.sendAt ? clockText(new Date(p.sendAt)) : null;
    const state = !stands
      ? "dropped"
      : !recorded(p)
        ? "planned in a chat with the older plan tool, still open (it may not be tonight's dinner)"
        : p.agreed
          ? "agreed"
          : sent
            ? "texted to them"
            : when && p.text
              ? `stands; the text goes out at ${when}`
              : "stands; nothing will be texted";
    out.push(
      `- ${p.dish.name}, put forward by ${nameOf(acct, p.by) ?? "somebody"} at ${clockText(new Date(p.ts))}: ${state}.${p.why ? ` Why: ${clip(p.why)}` : ""}`,
    );
  }
  for (const a of ev.answers) {
    if (!a.said) continue;
    out.push(`- ${nameOf(acct, a.who) ?? "Said back"}: ${quote(a.said)}`);
  }
  if (ev.outcome) {
    const o = ev.outcome;
    const what =
      o.what === "cooked"
        ? `cooked ${o.dish?.name ?? "it"}`
        : o.what === "other"
          ? `making something else${o.dish?.name ? ` (${o.dish.name})` : ""}`
          : o.what === "out"
            ? "eating out"
            : o.what === "leftovers"
              ? "leftovers"
              : "no dinner to plan";
    out.push(
      `- Settled: ${what}.${o.said ? ` ${nameOf(acct, o.who) ?? "They"}: ${quote(o.said)}` : ""}`,
    );
  }
  return out;
}

/** What they are aiming for: goals on record, each with the day it is due a check. */
function goalLines(account: string, acct: Account, entries: JournalEntry[], now: Date): string[] {
  return statements(account, { entries, now })
    .filter((s) => s.topic === "goal")
    .map((s) => {
      const who = nameOf(acct, s.who) ?? "Somebody";
      return `- ${who}, ${dayLabel(nightOf(new Date(s.ts)))}: ${quote(s.text, WHOLE)}${s.until ? ` (ask again after ${s.until})` : ""} [${s.id}]`;
    });
}

function saidLines(account: string, acct: Account, entries: JournalEntry[], now: Date): string[] {
  const standing = statements(account, { entries, now }).filter((s) => s.topic !== "goal");
  const out = standing.map((s) => {
    const who = nameOf(acct, s.who) ?? "Somebody";
    const day = dayLabel(nightOf(new Date(s.ts)));
    return `- ${who}, ${day}: ${quote(s.text, WHOLE)}${s.until ? ` (for now, until ${s.until})` : ""} [${s.id}]`;
  });
  const backed = (topic: string, value: string) =>
    standing.some(
      (s) => s.topic === topic && (s.value ?? "").toLowerCase() === value.toLowerCase(),
    );

  // What the registry holds that no statement stands behind, said as that.
  const unbacked: string[] = [];
  const foods = (acct.diet?.avoid ?? []).filter((f) => !backed("avoid_food", f));
  if (foods.length) unbacked.push(`never use ${foods.join(", ")}`);
  const methods = (acct.prefs?.avoid_methods ?? []).filter((m) => !backed("avoid_method", m));
  if (methods.length) {
    unbacked.push(`no ${methods.map(methodWord).join(", ")} dinners`);
  }
  if (acct.diet?.style && !standing.some((s) => s.topic === "style")) {
    unbacked.push(`they eat ${acct.diet.style}`);
  }
  if (acct.schedule?.dinner && !standing.some((s) => s.topic === "eat_time")) {
    unbacked.push(`dinner on the table at ${acct.schedule.dinner}`);
  }
  if (unbacked.length) {
    out.push(`- Set earlier, with nobody on record as saying it: ${unbacked.join("; ")}.`);
  }
  for (const d of dinnersOf(acct)) {
    if (d.on && d.meal === "dinner" && d.note) {
      out.push(
        `- Standing steer on the dinner text, since ${d.created.slice(0, 10)}: ${quote(d.note, WHOLE)}`,
      );
    }
  }
  return out.length ? out : ["- Nothing yet."];
}

function questionLines(acct: Account, qs: Question[], now: Date): string[] {
  // The ones that can be put now come first: only so many are shown.
  const ordered = [
    ...qs.filter((q) => !restsUntil(q, now)),
    ...qs.filter((q) => restsUntil(q, now)),
  ];
  return ordered.slice(0, QUESTIONS_SHOWN).flatMap((q) => {
    const asked = q.asked.at(-1);
    const rests = restsUntil(q, now);
    const put = asked
      ? `${nameOf(acct, asked.who) ?? "them"} on ${dayLabel(nightOf(new Date(asked.ts)))}`
      : "";
    const history = !asked
      ? " Not asked yet."
      : rests
        ? ` Put to ${put}, no answer yet: leave it until ${dayLabel(rests)} unless they bring it up.`
        : ` Last put to ${put}, no answer recorded.`;
    return [
      `- ${q.question} ${q.why}${history}`,
      `  Record the answer: ${q.record}. Key: ${q.key}`,
    ];
  });
}

function historyLines(acct: Account, nights: Evening[]): string[] {
  return nights.map((ev) => {
    const put = ev.proposals.map((p) => {
      const also = (p.also ?? []).map((a) => a.name);
      const grams = p.dish.protein_g ? `, ${Math.round(p.dish.protein_g)} g protein` : "";
      const how =
        p.by === "formula" ? " (automatic pick, texted)" : recorded(p) ? "" : " (older plan)";
      return `${p.dish.name}${grams}${how}${also.length ? ` (also offered: ${also.join(", ")})` : ""}`;
    });
    // A dish put forward twice in one night is one dish.
    const forward = [...new Set(put)];
    const said = ev.answers
      .filter((a) => a.said)
      .map((a) => {
        const who = nameOf(acct, a.who);
        return `${who ? `${who}: ` : ""}${quote(a.said)}`;
      });
    const o = ev.outcome;
    const end = !o
      ? "Nobody said what they ate."
      : o.what === "cooked"
        ? `Cooked: ${o.dish?.name ?? "the dish"}.`
        : o.what === "other"
          ? `They made something else${o.dish?.name ? `: ${o.dish.name}` : ""}.`
          : o.what === "out"
            ? "They ate out."
            : o.what === "leftovers"
              ? "Leftovers."
              : "No dinner to plan.";
    return `- ${dayLabel(ev.night)}: ${forward.length ? forward.slice(0, 5).join("; ") : "nothing put forward"}.${said.length ? ` Said back: ${said.slice(0, 4).join(" ")}` : ""} ${end}`;
  });
}

const CAT_ORDER = [
  "meat",
  "seafood",
  "produce",
  "dairy",
  "frozen",
  "pantry",
  "bakery",
  "condiment",
  "spice",
  "other",
];

function houseLines(ev: Evidence[], leftovers: string[]): string[] {
  const dinner = ev.filter((e) => !isConvenience(e.item));
  const group = (xs: Evidence[]) => {
    const by = new Map<string, string[]>();
    for (const e of xs) by.set(e.item.cat, [...(by.get(e.item.cat) ?? []), e.item.name]);
    return CAT_ORDER.filter((c) => by.has(c))
      .map((c) => `${c}: ${by.get(c)!.sort().join(", ")}`)
      .join(". ");
  };
  const sure = dinner.filter((e) => e.estimate === "fresh");
  const probably = dinner.filter((e) => e.estimate === "likely");
  const check = dinner.filter((e) => e.estimate === "unsure" || e.estimate === "doubtful");
  const soon = dinner
    .filter((e) => e.shelf && e.estimate !== "unsure" && e.estimate !== "doubtful")
    .filter((e) => e.age >= e.shelf!.life.low * 0.6)
    .map((e) => e.item.name);
  return [
    sure.length ? `- Sure of (bought, seen or cooked with lately). ${group(sure)}.` : "",
    probably.length
      ? `- Probably there (nothing says otherwise, and nobody has looked). ${group(probably)}.`
      : "",
    check.length
      ? `- Ask before relying on (old enough, or used often enough, to be gone). ${group(check)}.`
      : "",
    soon.length ? `- Worth using soon: ${soon.join(", ")}.` : "",
    leftovers.length ? `- Leftovers in the fridge: ${leftovers.join(", ")}.` : "",
  ].filter(Boolean);
}

export type Brief = { text: string; night: string; questions: Question[] };

/**
 * The brief for one night's dinner.
 *
 * `night` is a local calendar day; it defaults to today.
 */
export function tonightBrief(
  account: string,
  acct: Account,
  opts: { now?: Date; night?: string } = {},
): Brief {
  const now = opts.now ?? new Date();
  const night = opts.night ?? nightOf(now);
  const entries = readJournal(account);
  const all = evenings(account, { acct, entries });
  const tonight = all.get(night);
  const since = nightOf(new Date(new Date(`${night}T12:00:00`).getTime() - NIGHTS_SHOWN * DAY));
  const past = [...all.values()].filter((e) => e.night < night && e.night >= since).reverse();
  const questions = openQuestions(account, acct, { entries, now });
  const who = list(eaters(acct).map((e) => e.label));
  const weekday = DAY_NAME[new Date(`${night}T12:00:00`).getDay()];
  const text = textLine(acct, night);

  const items = fold(account);
  const ev = evidence(account, { now: now.getTime() });
  const leftovers = Object.values(items)
    .filter((i) => !i.gone && i.id.startsWith("leftover-"))
    .map((i) => i.name);

  // Dishes named on a recent night are left off the list of recipes: the
  // point of the list is what they have not just been offered.
  const lately = new Set(
    [...all.values()]
      .filter((e) => e.night >= nightOf(new Date(now.getTime() - 7 * DAY)))
      .flatMap((e) => e.proposals.flatMap((p) => (p.dish.recipe ? [p.dish.recipe] : []))),
  );
  const banned = new Set(acct.prefs?.avoid_methods ?? []);
  const stars = loadProfiles(account).favorites;
  const made = madeIndex(account);
  const offeredOn = new Map<string, string>();
  for (const e of all.values()) {
    for (const p of e.proposals) if (p.dish.recipe) offeredOn.set(p.dish.recipe, e.night);
  }
  const dinners = menu(account).filter((r) => r.cat === "dinner");
  const nameById = new Map(dinners.map((r) => [r.id, r.name]));
  // A variant is named for what changed ("Swiss version"), which says nothing alone.
  const fullName = (r: { id: string; name: string }) => {
    const base = r.id.includes("--") ? nameById.get(r.id.split("--")[0]!) : undefined;
    return base && base !== r.name ? `${base} (${r.name})` : r.name;
  };
  const pool = cookable(
    items,
    dinners.filter((r) => !lately.has(r.id)),
  )
    .filter((c) => !banned.has(methodOf(c.recipe) ?? ""))
    .map((c) => ({
      c,
      cooked: lastMade(made, c.recipe) ?? null,
      star: !!stars[c.recipe.id]?.length,
    }));
  // What they have starred, then what they have cooked (longest ago first, so
  // the list leads with a dinner they like and have not had lately), then the
  // rest by how little the ledger lacks.
  const rank = (x: (typeof pool)[number]) => (x.star ? 0 : x.cooked ? 1 : 2);
  const fits = pool
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (a.cooked ?? "").localeCompare(b.cooked ?? "") ||
        a.c.missing.length - b.c.missing.length ||
        a.c.recipe.minutes - b.c.recipe.minutes,
    )
    .slice(0, RECIPES_SHOWN)
    .map(({ c, cooked, star }) => {
      const m = methodOf(c.recipe);
      const offered = offeredOn.get(c.recipe.id);
      const bits = [
        `${c.recipe.minutes} min`,
        m ? methodWord(m) : null,
        star ? "starred" : null,
        cooked ? `cooked ${dayLabel(cooked)}` : null,
        offered ? `offered ${dayLabel(offered)}` : null,
        !c.missing.length
          ? null
          : c.missing.length <= 2
            ? `ledger lacks ${c.missing.map((n) => n.name).join(", ")}`
            : `ledger lacks ${c.missing.length}`,
      ].filter(Boolean);
      return `- ${fullName(c.recipe)} [${c.recipe.id}]: ${bits.join("; ")}.`;
    });

  const cooked = meals(account, new Date(now.getTime() - 21 * DAY))
    .reverse()
    .map((m) => `${m.name} (${dayLabel(dayKey(m.at))})`);

  const goals = goalLines(account, acct, entries, now);
  // The run, and then the run set against what is in the house: variety that
  // ignores the house is a shopping trip.
  const run = tally(served(past));
  const mainsOf = (...which: string[]) =>
    mainsInHouse(
      ev.filter((e) => !isConvenience(e.item) && which.includes(e.estimate)).map((e) => e.item),
    );
  const variety = [
    ...tallyLines(run),
    ...houseVarietyLines(run, mainsOf("fresh", "likely"), mainsOf("unsure", "doubtful")),
    ...spiceLines(spiceUse(account, now)),
  ];
  const mood = moodFor(acct, readWeather(account), now);
  const eat = clockOn(night, acct.schedule?.dinner);

  const body = [
    `Dinner for ${who || "this house"}, ${weekday} ${night}.`,
    mood.weather
      ? `Weather: ${Math.round(mood.weather.tempF)}F, ${mood.weather.short.toLowerCase()}.`
      : null,
    eat ? `They want dinner on the table at ${clockText(eat)}.` : null,
    text.line,
    "",
    "TONIGHT SO FAR",
    ...tonightLines(acct, tonight),
    "",
    "WHAT THEY ARE AIMING FOR (choose dinners that fit, and say how in the text)",
    ...(goals.length ? goals : ["- No goal is on record. See what you still need to ask."]),
    "",
    "WHAT THEY HAVE TOLD YOU",
    ...saidLines(account, acct, entries, now),
    questions.length ? "" : null,
    questions.length
      ? "WHAT YOU STILL NEED TO ASK (one at a time, when it fits the conversation)"
      : null,
    ...questionLines(acct, questions, now),
    "",
    `THE LAST ${NIGHTS_SHOWN} NIGHTS (newest first; "older plan" was made with the older tool and may not have been dinner)`,
    ...(past.length ? historyLines(acct, past) : ["- Nothing on record."]),
    cooked.length ? `- Logged as cooked in the last three weeks: ${cooked.join("; ")}.` : null,
    variety.length ? "" : null,
    variety.length
      ? "VARIETY (put forward what this run has been missing, unless they asked for something)"
      : null,
    ...variety,
    "",
    "IN THE HOUSE (from receipts, photos and what people said; a receipt does not prove any is left)",
    ...houseLines(ev, leftovers),
    "",
    `THEIR DINNER RECIPES (${fits.length} of ${pool.length}; none offered in the last week; each has a page to send)`,
    "The ledger matches an ingredient by its name, so another brand of the same thing reads as lacking. Trust the house list over that note.",
    ...(fits.length ? fits : ["- None."]),
  ]
    .filter((l): l is string => l !== null)
    .join("\n");

  return { text: body, night, questions };
}

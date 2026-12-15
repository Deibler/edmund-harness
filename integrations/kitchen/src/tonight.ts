/**
 * The day's two unattended steps for a night's dinner: asking for it to be
 * planned in the morning, and delivering the text when its time comes.
 *
 * The model decides the dinner; nothing here does. The morning pass wakes the
 * household's session to plan the night, which records a dinner and the
 * message to send. The watch pass delivers that message at the recorded time.
 * The old formula (`schedules.ts`) still sends at the household's usual time,
 * but only on a night nobody has spoken for, so a text always arrives.
 *
 * Before 2026-12-15 the formula was the only path: it sent at one fixed time,
 * could not read the note the household left on its own schedule, and fired
 * on nights a dinner had already been agreed in a chat.
 */

import { householdTitle } from "./accounts.ts";
import { usualTextTime } from "./brief.ts";
import { textRecipients } from "./dinner.ts";
import { type Evening, eveningOf, plainDue, reached, recorded, textDue } from "./evenings.ts";
import { type Proposed, journal, nightOf, readJournal, stampOf } from "./journal.ts";
import { type ReviewResult, morningReview } from "./review.ts";
import { GRACE_MIN, dinnersOf, recipeUrl, saveDinners, sendTo } from "./schedules.ts";
import type { Account } from "./types.ts";
import type { MorningPart, WakeOpts } from "./wake.ts";

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Whether anybody has said anything about tonight's dinner on the record: a
 * dinner put forward through the journal, a person's answer, or an outcome.
 * Of what is worked out from the ledger only one thing counts: a plan that
 * still stands for a dish known to be a dinner (`agreed`), which is what the
 * site's Make button and a request in a chat leave behind. Texting a dinner
 * over the one they chose an hour ago is the failure this exists to stop. A
 * plan for anything else may be cookies, and so may the meal somebody
 * confirmed from it: counting one would silence a dinner text over a dessert.
 */
export function spokenFor(ev: Evening): boolean {
  return (
    (ev.outcome !== null && recorded(ev.outcome)) ||
    ev.proposals.some(recorded) ||
    ev.answers.some(recorded) ||
    ev.current?.agreed === true
  );
}

/** Whether the journal holds anything for this night. Cheap: one small file. */
function journaled(account: string, night: string): boolean {
  return readJournal(account).some((e) => "night" in e && e.night === night);
}

/**
 * The night to plan this morning, or null: a night the household gets a
 * dinner text, that nobody has spoken for yet.
 */
export function planDue(account: string, acct: Account, now = new Date()): string | null {
  const night = nightOf(now);
  if (!usualTextTime(acct, night)) return null;
  return spokenFor(eveningOf(account, night, acct)) ? null : night;
}

/** The wake key for a night's planning. One wake per night. */
export const planKey = (night: string) => `dinner:${night}`;

/**
 * What the morning turn is asked to do. It names the steps and the two things
 * the formula could never do (vary the run, fit what they are aiming for);
 * everything it needs to decide with is in the brief it is told to read.
 */
export function planText(title: string, night: string): string {
  const weekday = DAY_NAMES[new Date(`${night}T12:00:00`).getDay()];
  return [
    `[Kitchen · ${title}] Plan tonight's dinner (${weekday} ${night}). Nobody asked for this, and nothing you`,
    "write in this turn is sent: the dinner text is delivered for you, later, from what you record.",
    "",
    "1. kitchen_brief. It is everything you need: do not look items up one by one.",
    "2. Choose tonight's dinner the way somebody who was there all fortnight would. The main has to",
    "   be something the house already has. The brief says which proteins are in the house and which",
    "   of those they have not had lately: start there. When the protein the run is missing is not in",
    "   the house, change the format and the cuisine instead, and do not send them to a shop for",
    "   tonight's main. Never a dish they turned down this week, and nothing they have said no to.",
    "   Fit what they are aiming for. Their own recipes they have not had lately come first; write a",
    "   new one (kitchen_recipe_save) when the house suggests a better dinner than any of those.",
    "   Saving matches each ingredient to the house by name and tells you what it could not match.",
    '3. kitchen_dinner action:"suggest" with the dish, its protein and format, your estimate of protein',
    "   and calories a serving, lead_minutes (first step to table, thawing included), and text: what",
    "   they should get, in your voice, in two sentences at most. Name the dinner and how it fits what",
    "   they are aiming for; say when to start it only if that is earlier than they would guess; at",
    "   most one small thing to pick up, never the main. If a second dinner of a different kind is",
    "   close, offer it in also and name it in the text.",
    "4. If the brief lists something you still need to ask that is not resting, and it fits in a",
    '   clause, ask it at the end of the text and mark it with kitchen_household action:"asked". One',
    "   question at most, and none is fine: a text that is only tonight's dinner is a good text.",
    "",
    "If the brief shows tonight is already settled (agreed, cooked, off, or a dinner you already put",
    "forward), change nothing.",
  ].join("\n");
}

/** The night's planning as a part of the morning's one turn (`wakeForReview`). */
export const planPart = (title: string, night: string): MorningPart => ({
  key: planKey(night),
  text: planText(title, night),
});

/**
 * The morning's unattended turn for one household: the inventory review and,
 * on a night they get a dinner text that nobody has spoken for, the dinner to
 * plan. One wake for both (`wakeForReview`). The dinner text itself is
 * delivered later, by the watch pass, from what that turn records; when it
 * records nothing, the formula's text goes as it always has.
 */
export function morningTurn(
  account: string,
  acct: Account,
  opts: { now?: Date; create?: WakeOpts["create"] } = {},
): { night: string | null; review: ReviewResult } {
  const now = opts.now ?? new Date();
  const night = planDue(account, acct, now);
  const review = morningReview(account, acct, {
    now: now.getTime(),
    ...(opts.create ? { create: opts.create } : {}),
    ...(night ? { also: planPart(householdTitle(acct), night) } : {}),
  });
  return { night, review };
}

export type Delivery = {
  proposal: Proposed;
  /** True when the dinner had no message of its own and the plain line went. */
  plain: boolean;
  sent: string[];
  failed: Array<{ principal: string; why: string }>;
};

/** The one line sent for a dinner that was recorded without a message. */
export function plainText(acct: Account, p: Proposed): string {
  const url = p.dish.recipe ? recipeUrl(acct, p.dish.recipe) : null;
  return `Dinner tonight: ${p.dish.name}.${url ? ` Recipe: ${url}` : ""}`;
}

/** How long a person whose send failed waits before it is tried again. */
const RETRY_SEND_MIN = 5;

/**
 * Send tonight's recorded dinner text to whoever has not had it, if it is
 * due: the message recorded with the dinner at its own time, or the plain
 * line at the usual time for a dinner recorded without one.
 *
 * The receipt is written before the send and taken back if the send fails.
 * Written after, a journal that could not be written (a full disk) would
 * leave a delivered text looking unsent, and this runs every ten seconds: the
 * same text would go out about 450 times before its window closed. So a
 * receipt that cannot be written stops the send, and one that cannot be taken
 * back leaves that person without tonight's text. A failed send is tried
 * again every `RETRY_SEND_MIN` minutes while the window is open.
 */
export function deliverPlanned(
  account: string,
  acct: Account,
  now = new Date(),
  send: (principal: string, body: string) => void = sendTo,
): Delivery | null {
  const night = nightOf(now);
  // Every ten seconds for every household: nothing recorded, nothing to fold.
  if (!journaled(account, night)) return null;
  const ev = eveningOf(account, night, acct);
  const usual = usualTextTime(acct, night);
  const own = textDue(ev, now, GRACE_MIN, usual);
  const p = own ?? plainDue(ev, usual, now, GRACE_MIN);
  if (!p) return null;
  const body = own?.text?.trim() || plainText(acct, p);
  const had = reached(ev, p.id);
  const triedLately = (principal: string) =>
    ev.unsent.some(
      (s) =>
        s.proposal === p.id &&
        s.to.includes(principal) &&
        now.getTime() - Date.parse(s.ts) < RETRY_SEND_MIN * 60_000,
    );
  const owed = textRecipients(acct).filter(
    (x) => !had.has(x.principal) && !triedLately(x.principal),
  );
  if (!owed.length) return null;
  const out: Delivery = { proposal: p, plain: !own, sent: [], failed: [] };
  const ts = stampOf(now);
  for (const person of owed) {
    const [receipt] = journal(
      account,
      [{ kind: "sent", night, proposal: p.id, to: [person.principal] }],
      ts,
    );
    try {
      send(person.principal, body);
      out.sent.push(person.principal);
    } catch (e) {
      const why = (e as Error).message;
      out.failed.push({ principal: person.principal, why });
      journal(
        account,
        [{ kind: "withdrawn", target: receipt!.id, why: `send failed: ${why.slice(0, 200)}` }],
        ts,
      );
    }
  }
  return out;
}

/**
 * Whether the formula should stay out of tonight, and mark its schedules
 * fired for the day when so, which is what makes this a once-a-day decision
 * and a once-a-day log line. Returns the reason, or null when the formula
 * should go ahead.
 */
export function standDown(account: string, acct: Account, now = new Date()): string | null {
  const night = nightOf(now);
  // Asked only while the formula's text is due, so the ledger is read here: a
  // dinner they chose on the site an hour ago is on the ledger and nowhere else.
  const ev = eveningOf(account, night, acct);
  if (!spokenFor(ev)) return null;
  const mine = (d: { on: boolean; meal: string }) => d.on && d.meal === "dinner";
  if (dinnersOf(acct).some((d) => mine(d) && d.fired !== night)) {
    saveDinners(
      account,
      dinnersOf(acct).map((d) => (mine(d) ? { ...d, fired: night } : d)),
    );
  }
  if (ev.outcome) return `tonight is settled (${ev.outcome.what})`;
  const p = ev.current;
  if (!p) return "tonight's dinner was turned down and is being settled in a chat";
  if (p.agreed) {
    return recorded(p)
      ? `${p.dish.name} is agreed`
      : `a plan for ${p.dish.name} was opened today and still stands`;
  }
  if (p.text && p.sendAt) return `${p.dish.name} has its own text`;
  return `${p.dish.name} was put forward with no text, so it gets the plain line`;
}

/**
 * The day's two unattended steps for a night's dinner.
 *
 * What these hold:
 *
 *   - the morning plan is asked for once, on a night that gets a dinner text
 *     and that nobody has spoken for;
 *   - the text recorded with a dinner goes at its own time, once to each
 *     person, and a failed send is retried for that person only;
 *   - a dinner that is agreed, off or replaced is not texted;
 *   - a dinner recorded with no message still reaches them, in one plain
 *     line at the usual time, so a quiet morning turn cannot silence dinner;
 *   - the formula sends only on a night nobody has spoken for, and a plan
 *     made with the older tool does not count as speaking for it.
 *
 * Runs against a scratch KITCHEN_DIR. Nothing here can send a message: the
 * sender is a function the test passes in.
 */

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-tonight-"));
process.env.KITCHEN_DIR = BASE;
mkdirSync(join(BASE, "tenants", "t", "cookbook"), { recursive: true });
const A = "imessage:dm:+15550100001";
const B = "imessage:dm:+15550100004";
const schedule = (id: string, at: string, meal: string, days: number[] = []) => ({
  id,
  at,
  days,
  to: [A, B],
  meal,
  on: true,
  created: "2026-01-01T00:00:00+00:00",
});
writeFileSync(
  join(BASE, "tenants.json"),
  JSON.stringify({
    version: 1,
    tenants: {
      t: {
        name: "test",
        created: "2026-01-01T00:00:00+00:00",
        members: [A, B],
        people: { [A]: "Alex", [B]: "Sam" },
        wake: B,
        site: { url: "https://kitchen.example.com/t/index.html?key=k" },
        schedule: { dinner: "18:45" },
        dinners: [schedule("d1", "15:00", "dinner"), schedule("l1", "11:30", "lunch")],
      },
      // Dinner texts on Mondays only.
      mondays: {
        name: "mondays",
        created: "2026-01-01T00:00:00+00:00",
        members: [A],
        people: { [A]: "Alex" },
        dinners: [schedule("d2", "15:00", "dinner", [1])],
      },
    },
  }),
);
writeFileSync(
  join(BASE, "tenants", "t", "cookbook", "garlic-shrimp-bowls.json"),
  JSON.stringify({
    id: "garlic-shrimp-bowls",
    base: null,
    name: "Garlic shrimp bowls",
    desc: "",
    minutes: 25,
    serves: 2,
    needs: [["shrimp", 1]],
    ingredients: [],
    steps: [],
    cat: "dinner",
    built: "2026-01-01T00:00:00+00:00",
  }),
);

const { append } = await import("../src/store.ts");
const { recordDinner } = await import("../src/dinner.ts");
const { clockOn, eveningOf } = await import("../src/evenings.ts");
const { due } = await import("../src/schedules.ts");
const { getAccount, householdTitle } = await import("../src/accounts.ts");
const { journalPath } = await import("../src/journal.ts");
const {
  deliverPlanned,
  morningTurn,
  planDue,
  planKey,
  planPart,
  planText,
  plainText,
  spokenFor,
  standDown,
} = await import("../src/tonight.ts");
const { wakeForReview } = await import("../src/wake.ts");

import { check, section } from "./harness.ts";

const acct = (id = "t") => getAccount(id)!;
const at = (day: string, hhmm: string) => clockOn(day, hhmm)!;
const URL = "https://kitchen.example.com/t/recipe/garlic-shrimp-bowls.html?key=k";
const shrimp = {
  name: "Garlic shrimp bowls",
  recipe: "garlic-shrimp-bowls",
  protein: "shrimp" as const,
  format: "rice or grain bowl" as const,
};
const tacos = { name: "Beef tacos", protein: "beef" as const, format: "tacos or wraps" as const };

/** A sender that records what it was asked to send, and can refuse one person. */
function outbox(refuse: string[] = []) {
  const sent: Array<{ to: string; body: string }> = [];
  return {
    sent,
    send: (to: string, body: string) => {
      if (refuse.includes(to)) throw new Error("Messages is not answering");
      sent.push({ to, body });
    },
  };
}

/* ── the morning plan ────────────────────────────────────────────────────── */

section("asking for the night to be planned");

const TUE = "2026-01-13";
check(
  "a night with a dinner text and nothing said is due a plan",
  planDue("t", acct(), at(TUE, "05:12")) === TUE,
);
check(
  "a night that gets no dinner text is not",
  planDue("mondays", acct("mondays"), at(TUE, "05:12")) === null,
);
check(
  "the same household's Monday is",
  planDue("mondays", acct("mondays"), at("2026-01-12", "05:12")) === "2026-01-12",
);

const jobs: Array<{ sessionKey: string; systemEvent: string }> = [];
const create = (j: { sessionKey: string; systemEvent: string }) => {
  jobs.push(j);
  return { id: `job${jobs.length}` };
};
const w1 = wakeForReview("t", acct(), [], {
  also: planPart("Test kitchen", TUE),
  create: create as never,
  now: at(TUE, "05:12").getTime(),
});
check("the plan is asked for in the household's wake session", w1.woke[0]?.session === B);
check(
  "under a key for the night",
  w1.woke[0]?.keys[0] === planKey(TUE) && planKey(TUE) === `dinner:${TUE}`,
);
const event = jobs[0]?.systemEvent ?? "";
check(
  "the event names the night and the three tools",
  event.includes(TUE) &&
    event.includes("Tuesday") &&
    event.includes("kitchen_brief") &&
    event.includes('kitchen_dinner action:"suggest"') &&
    event.includes("kitchen_household"),
);
check("and asks for no reply to anyone", event.trimEnd().endsWith("KEEP_QUIET."));
check(
  "it says the main comes from the house, and the text is short",
  /main has to\s+be something the house already has/.test(event) &&
    /never the main/.test(event) &&
    /two sentences at most/.test(event),
);
check("it is the same text planText gives", event.startsWith(planText("Test kitchen", TUE)));
const w2 = wakeForReview("t", acct(), [], {
  also: planPart("Test kitchen", TUE),
  create: create as never,
  now: at(TUE, "05:13").getTime(),
});
check("a second pass a minute later asks nobody again", w2.woke.length === 0 && jobs.length === 1);

/* ── nothing said: the formula's night ───────────────────────────────────── */

section("a night nobody has spoken for");

check(
  "nothing is delivered",
  deliverPlanned("t", acct(), at(TUE, "15:01"), outbox().send) === null,
);
check("the formula is not stood down", standDown("t", acct(), at(TUE, "15:01")) === null);
check(
  "and its schedule is still due",
  due(acct(), at(TUE, "15:01")).some((d) => d.id === "d1"),
);

// A plan made with the older tool says nothing about dinner: it may be cookies.
append("t", [
  {
    op: "plan",
    item: null,
    plan: {
      id: "p1",
      meal: "Sugar cookies",
      when: "tonight",
      lines: [],
      created: at(TUE, "09:00").toISOString(),
    },
    ts: at(TUE, "09:00").toISOString(),
  },
]);
check(
  "a plan from the older tool does not speak for the night",
  !spokenFor(eveningOf("t", TUE, acct())) && standDown("t", acct(), at(TUE, "15:01")) === null,
);
check("so the morning plan is still due", planDue("t", acct(), at(TUE, "05:12")) === TUE);
append("t", [
  {
    op: "plan_done",
    item: null,
    plan_id: "p1",
    why: "Sugar cookies",
    ts: at(TUE, "13:00").toISOString(),
  },
]);
check(
  "nor does a meal confirmed from one: baking cookies does not cancel the dinner text",
  eveningOf("t", TUE, acct()).outcome !== null &&
    !spokenFor(eveningOf("t", TUE, acct())) &&
    standDown("t", acct(), at(TUE, "15:01")) === null &&
    due(acct(), at(TUE, "15:01")).some((d) => d.id === "d1"),
);

/* ── a dinner with its own text ──────────────────────────────────────────── */

section("delivering the text recorded with a dinner");

const WED = "2026-01-14";
append("t", [
  {
    op: "add",
    item: "shrimp",
    qty: 2,
    unit: "bag",
    fields: { name: "Shrimp", cat: "seafood", loc: "freezer" },
  },
]);
recordDinner(
  "t",
  {
    action: "suggest",
    night: WED,
    dish: shrimp,
    by: "edmund",
    text: "Garlic shrimp bowls tonight, 25 minutes.",
    lead_minutes: 25,
  },
  at(WED, "05:15"),
);
check("the night is spoken for", spokenFor(eveningOf("t", WED, acct())));
check("so no second plan is asked for", planDue("t", acct(), at(WED, "05:20")) === null);
check(
  "nothing goes before its time",
  deliverPlanned("t", acct(), at(WED, "14:59"), outbox().send) === null,
);

const o1 = outbox([B]);
const d1 = deliverPlanned("t", acct(), at(WED, "15:00"), o1.send);
check(
  "at its time it goes to whoever can be reached",
  d1?.sent.join() === A && o1.sent.length === 1,
);
check("the one that failed is reported, not dropped", d1?.failed[0]?.principal === B);
check(
  "the body is the recorded text with the page link",
  o1.sent[0]?.body === `Garlic shrimp bowls tonight, 25 minutes. ${URL}`,
);
check("it is not called the plain line", d1?.plain === false);

check(
  "the next pass does not try the failed one again at once",
  deliverPlanned("t", acct(), at(WED, "15:01"), outbox().send) === null,
);
const o2 = outbox();
const d2 = deliverPlanned("t", acct(), at(WED, "15:05"), o2.send);
check(
  "five minutes on it texts only the person still owed",
  d2?.sent.join() === B && o2.sent.length === 1 && o2.sent[0]?.to === B,
);
check(
  "and once everybody has it, nothing more is sent",
  deliverPlanned("t", acct(), at(WED, "15:11"), outbox().send) === null,
);
check(
  "the failed attempt is on record, apart from the receipts",
  eveningOf("t", WED, acct()).unsent.length === 1 && eveningOf("t", WED, acct()).sent.length === 2,
);

const why = standDown("t", acct(), at(WED, "15:01"));
check("the formula stands down, and says why", why === "Garlic shrimp bowls has its own text");
check(
  "its dinner schedule is no longer due",
  !due(acct(), at(WED, "15:01")).some((d) => d.id === "d1"),
);
check("a lunch schedule is left alone", acct().dinners?.find((d) => d.id === "l1")?.fired !== WED);

/* ── a text the machine slept through ────────────────────────────────────── */

section("an early text that was missed");

const THU = "2026-01-15";
recordDinner(
  "t",
  {
    action: "suggest",
    night: THU,
    dish: { ...tacos, name: "Braised beef tacos" },
    by: "edmund",
    text: "Braised beef tacos tonight. Start the beef by 12:45.",
    lead_minutes: 360,
  },
  at(THU, "05:15"),
);
const o3 = outbox([B]);
deliverPlanned("t", acct(), at(THU, "12:31"), o3.send);
check(
  "a six-hour dinner is texted at half past twelve",
  o3.sent.length === 1 && o3.sent[0]?.to === A,
);
check(
  "between its window and the usual time, nothing",
  deliverPlanned("t", acct(), at(THU, "14:30"), outbox().send) === null,
);
const o4 = outbox();
const d4 = deliverPlanned("t", acct(), at(THU, "15:01"), o4.send);
check(
  "at the usual time it reaches the person who was missed, and only them",
  d4?.sent.join() === B &&
    o4.sent.length === 1 &&
    /Braised beef tacos/.test(o4.sent[0]?.body ?? ""),
);

// A text Edmund timed for later than the usual hour waits for its own time.
const LATE = "2026-02-03";
recordDinner(
  "t",
  {
    action: "suggest",
    night: LATE,
    dish: shrimp,
    by: "edmund",
    text: "Shrimp bowls tonight, start at six.",
    send_at: "17:00",
  },
  at(LATE, "05:15"),
);
check(
  "a text timed after the usual hour is not sent at the usual hour",
  deliverPlanned("t", acct(), at(LATE, "15:01"), outbox().send) === null,
);
const o8 = outbox();
deliverPlanned("t", acct(), at(LATE, "17:00"), o8.send);
check("it goes at its own time", o8.sent.length === 2);

// A record that cannot be written must stop the send: this runs every ten
// seconds, and a text sent with no receipt would be sent again each time.
const FULL = "2026-02-04";
recordDinner(
  "t",
  { action: "suggest", night: FULL, dish: shrimp, by: "edmund", text: "Shrimp bowls tonight." },
  at(FULL, "05:15"),
);
chmodSync(journalPath("t"), 0o444);
const o9 = outbox();
let refused = "";
try {
  deliverPlanned("t", acct(), at(FULL, "15:00"), o9.send);
} catch (e) {
  refused = (e as Error).message;
}
chmodSync(journalPath("t"), 0o644);
check("with the journal unwritable, nothing is sent", o9.sent.length === 0 && refused !== "");
const o10 = outbox();
deliverPlanned("t", acct(), at(FULL, "15:01"), o10.send);
check("and it goes once the journal can be written again", o10.sent.length === 2);

/* ── agreed, off, replaced ───────────────────────────────────────────────── */

section("dinners that must not be texted");

const FRI = "2026-01-16";
recordDinner(
  "t",
  { action: "suggest", night: FRI, dish: shrimp, by: "edmund", text: "Shrimp bowls tonight." },
  at(FRI, "05:15"),
);
recordDinner(
  "t",
  { action: "agreed", night: FRI, dish: tacos, by: A, because: { who: A, said: "tacos instead" } },
  at(FRI, "13:00"),
);
check(
  "a dinner they changed and agreed is not texted",
  deliverPlanned("t", acct(), at(FRI, "15:01"), outbox().send) === null,
);
check(
  "the formula stands down for it",
  standDown("t", acct(), at(FRI, "15:01")) === "Beef tacos is agreed",
);

const SAT = "2026-01-17";
recordDinner(
  "t",
  { action: "suggest", night: SAT, dish: shrimp, by: "edmund", text: "Shrimp bowls tonight." },
  at(SAT, "05:15"),
);
recordDinner(
  "t",
  {
    action: "off",
    night: SAT,
    what: "out",
    by: "edmund",
    because: { who: B, said: "we are eating out" },
  },
  at(SAT, "11:00"),
);
check(
  "a night they are eating out is not texted",
  deliverPlanned("t", acct(), at(SAT, "15:01"), outbox().send) === null,
);
check(
  "and the formula stays out of it",
  standDown("t", acct(), at(SAT, "15:01")) === "tonight is settled (out)" &&
    !due(acct(), at(SAT, "15:01")).some((d) => d.id === "d1"),
);

const SUN = "2026-01-18";
recordDinner(
  "t",
  { action: "suggest", night: SUN, dish: shrimp, by: "edmund", text: "Shrimp bowls tonight." },
  at(SUN, "05:15"),
);
recordDinner(
  "t",
  {
    action: "suggest",
    night: SUN,
    dish: tacos,
    by: "edmund",
    text: "Beef tacos tonight instead.",
    because: { who: A, said: "no shrimp tonight" },
  },
  at(SUN, "10:00"),
);
const o5 = outbox();
deliverPlanned("t", acct(), at(SUN, "15:00"), o5.send);
check(
  "a replaced dinner's text is not sent; its replacement's is",
  o5.sent.length === 2 && o5.sent.every((m) => m.body === "Beef tacos tonight instead."),
);

/* ── a dinner with no message ────────────────────────────────────────────── */

section("a dinner recorded with no message");

const MON = "2026-01-19";
recordDinner("t", { action: "suggest", night: MON, dish: shrimp, by: "edmund" }, at(MON, "05:15"));
check(
  "nothing goes before the usual time",
  deliverPlanned("t", acct(), at(MON, "14:59"), outbox().send) === null,
);
const o6 = outbox();
const d6 = deliverPlanned("t", acct(), at(MON, "15:00"), o6.send);
check("at the usual time both are told", d6?.sent.length === 2 && d6.plain === true);
check(
  "in one plain line naming the dinner, with its page",
  o6.sent[0]?.body === `Dinner tonight: Garlic shrimp bowls. Recipe: ${URL}` &&
    o6.sent[0]?.body === plainText(acct(), d6!.proposal),
);
check("once", deliverPlanned("t", acct(), at(MON, "15:01"), outbox().send) === null);
check(
  "and the formula says nothing beside it",
  /plain line/.test(standDown("t", acct(), at(MON, "15:01")) ?? ""),
);

const TU2 = "2026-01-20";
recordDinner("t", { action: "suggest", night: TU2, dish: tacos, by: "edmund" }, at(TU2, "05:15"));
check(
  "a machine that slept through the window sends no plain line late",
  deliverPlanned("t", acct(), at(TU2, "16:16"), outbox().send) === null,
);
const o7 = outbox();
deliverPlanned("t", acct(), at(TU2, "16:15"), o7.send);
check(
  "a dish with no page gets the line with no link",
  o7.sent[0]?.body === "Dinner tonight: Beef tacos.",
);

/* ── the daily pass's step ───────────────────────────────────────────────── */

section("the morning's one turn");

const FRESH = "2026-03-03";
const mJobs: Array<{ sessionKey: string; systemEvent: string }> = [];
const mCreate = (j: { sessionKey: string; systemEvent: string }) => {
  mJobs.push(j);
  return { id: `m${mJobs.length}` };
};
const m1 = morningTurn("t", acct(), { now: at(FRESH, "05:12"), create: mCreate as never });
check(
  "a night nobody has spoken for is planned in the morning's turn",
  m1.night === FRESH &&
    mJobs.length === 1 &&
    mJobs[0]?.sessionKey === B &&
    (mJobs[0]?.systemEvent ?? "").includes(planText(householdTitle(acct()), FRESH)),
);
check("under the night's key", (m1.review.wake?.woke[0]?.keys ?? []).includes(planKey(FRESH)));
recordDinner(
  "t",
  { action: "off", night: "2026-03-04", what: "out", by: A },
  at("2026-03-04", "04:00"),
);
const m2 = morningTurn("t", acct(), { now: at("2026-03-04", "05:12"), create: mCreate as never });
check(
  "a night somebody has spoken for is not planned",
  m2.night === null && !mJobs.slice(1).some((j) => j.systemEvent.includes("Plan tonight's dinner")),
);
const m3 = morningTurn("mondays", acct("mondays"), {
  now: at("2026-03-03", "05:12"),
  create: mCreate as never,
});
check(
  "a night with no dinner text is not planned",
  m3.night === null && !mJobs.some((j) => j.sessionKey === A),
);

const WE2 = "2026-01-21";
recordDinner("t", { action: "suggest", night: WE2, dish: shrimp, by: "edmund" }, at(WE2, "05:15"));
recordDinner(
  "t",
  {
    action: "suggest",
    night: WE2,
    dish: shrimp,
    by: "edmund",
    because: { who: A, said: "not tonight" },
  },
  at(WE2, "09:00"),
);
recordDinner(
  "t",
  {
    action: "agreed",
    night: WE2,
    dish: shrimp,
    by: A,
    because: { who: A, said: "ok fine, shrimp" },
  },
  at(WE2, "09:30"),
);
check(
  "an agreed dinner gets no plain line either",
  deliverPlanned("t", acct(), at(WE2, "15:00"), outbox().send) === null,
);

/* ── a dinner they chose somewhere else ──────────────────────────────────── */

section("a dinner chosen on the site or with the older tool");
// A plan that stands for a dish known to be a dinner is the dinner they chose:
// the site's Make button and a request in a chat both leave exactly this.
const SITE = "2026-01-29"; // a Thursday
append("t", [
  {
    op: "plan",
    item: null,
    plan: {
      id: "p-site",
      meal: "Garlic shrimp bowls",
      when: "tonight",
      lines: [],
      created: at(SITE, "13:40").toISOString(),
    },
    ts: at(SITE, "13:40").toISOString(),
  },
]);
check(
  "a standing plan for a known dinner speaks for the night",
  spokenFor(eveningOf("t", SITE, acct())),
);
check("so the morning has nothing to plan", planDue("t", acct(), at(SITE, "13:45")) === null);
check(
  "and the formula's text is stood down, with the reason",
  /Garlic shrimp bowls was opened today and still stands/.test(
    standDown("t", acct(), at(SITE, "15:01")) ?? "",
  ) && !due(acct(), at(SITE, "15:02")).some((d) => d.id === "d1"),
);
check(
  "nothing is texted for it: they chose it themselves",
  deliverPlanned("t", acct(), at(SITE, "15:01"), outbox().send) === null,
);
const SITE2 = "2026-02-02"; // a Monday
append("t", [
  {
    op: "plan",
    item: null,
    plan: {
      id: "p-site2",
      meal: "Garlic shrimp bowls",
      when: "tonight",
      lines: [],
      created: at(SITE2, "10:00").toISOString(),
    },
    ts: at(SITE2, "10:00").toISOString(),
  },
  {
    op: "plan_void",
    item: null,
    plan_id: "p-site2",
    why: "never made",
    ts: at(SITE2, "11:00").toISOString(),
  },
]);
check(
  "a dinner plan that was dropped again speaks for nothing",
  !spokenFor(eveningOf("t", SITE2, acct())) &&
    standDown("t", acct(), at(SITE2, "15:01")) === null &&
    due(acct(), at(SITE2, "15:01")).some((d) => d.id === "d1"),
);

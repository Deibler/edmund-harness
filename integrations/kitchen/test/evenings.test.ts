/**
 * One night's dinner as a record, and when its text goes out.
 *
 * What goes wrong here reaches two phones or loses a person's words:
 *
 *   - a text for a dinner somebody already turned down;
 *   - a six-hour dinner texted at three in the afternoon;
 *   - a text at five in the morning, or hours late after the machine slept;
 *   - a "no" that the next morning's brief cannot see.
 *
 * Runs against a scratch KITCHEN_DIR.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-evenings-"));
process.env.KITCHEN_DIR = BASE;
mkdirSync(join(BASE, "tenants", "t", "cookbook"), { recursive: true });
const A = "imessage:dm:+15550100001";
const account = {
  name: "test",
  created: "2026-01-01T00:00:00+00:00",
  members: [A],
  people: { [A]: "Alex" },
  dinners: [
    {
      id: "d1",
      at: "15:00",
      days: [1, 2, 3, 4],
      to: [A],
      meal: "dinner",
      on: true,
      created: "2026-01-01T00:00:00+00:00",
      picks: [{ day: "2026-01-06", recipe: "shrimp-bowls" }],
    },
  ],
};
writeFileSync(join(BASE, "tenants.json"), JSON.stringify({ version: 1, tenants: { t: account } }));
const recipe = (id: string, name: string, cat: string) =>
  writeFileSync(
    join(BASE, "tenants", "t", "cookbook", `${id}.json`),
    JSON.stringify({
      id,
      base: null,
      name,
      desc: "",
      minutes: 30,
      serves: 2,
      needs: [],
      ingredients: [],
      steps: [],
      cat,
      built: "2026-01-01T00:00:00+00:00",
    }),
  );
recipe("shrimp-bowls", "Shrimp bowls", "dinner");
recipe("crinkle-cookies", "Crinkle cookies", "dessert");
recipe("cajun-chicken-rigatoni", "Cajun chicken rigatoni", "dinner");

const { journal, readJournal, nightOf } = await import("../src/journal.ts");
const {
  DINNER_SRC,
  EARLIEST_SEND,
  HEADS_UP_MIN,
  clockOn,
  evenings,
  recorded,
  sendTimeFor,
  textDue,
} = await import("../src/evenings.ts");
const { GRACE_MIN } = await import("../src/schedules.ts");
const { append } = await import("../src/store.ts");
const { getAccount } = await import("../src/accounts.ts");

import { check, section } from "./harness.ts";

const acct = getAccount("t")!;
const night = (n: string) => evenings("t", { acct }).get(n);
// Local wall-clock moments, so the file means the same in any timezone.
const at = (day: string, hhmm: string) => clockOn(day, hhmm)!;
const iso = (day: string, hhmm: string) => at(day, hhmm).toISOString();
const dish = (name: string) => ({ name });

/* ── the journal itself ──────────────────────────────────────────────────── */

section("the journal");
check("a household with no journal has no entries", readJournal("t").length === 0);
check(
  "the night of a moment is its local day",
  nightOf(at("2026-01-13", "23:30")) === "2026-01-13",
);

/* ── what stands ─────────────────────────────────────────────────────────── */

section("what stands for a night");
const N1 = "2026-01-13"; // a Tuesday
journal(
  "t",
  [
    {
      kind: "proposed",
      night: N1,
      dish: dish("Lemon cod"),
      by: "edmund",
      text: "Tonight: lemon cod.",
      sendAt: iso(N1, "15:00"),
    },
  ],
  iso(N1, "05:15"),
);
const first = night(N1)!.current!;
check("a dinner put forward stands", first?.dish.name === "Lemon cod");
check(
  "and its text is due inside the window",
  textDue(night(N1), at(N1, "15:01"), GRACE_MIN)?.id === first.id,
);
check("not a minute before its time", textDue(night(N1), at(N1, "14:59"), GRACE_MIN) === null);
check(
  "and not after the machine slept through the window",
  textDue(night(N1), at(N1, "17:00"), GRACE_MIN) === null,
);

// A "no" and the dinner that replaces it are written in one call, in the same second.
journal(
  "t",
  [
    {
      kind: "answer",
      night: N1,
      who: A,
      said: "no fish tonight",
      verdict: "no",
      proposal: first.id,
    },
    { kind: "proposed", night: N1, dish: dish("Beef tacos"), by: "edmund", agreed: true },
  ],
  iso(N1, "13:00"),
);
check(
  "a replacement written with the no is what stands",
  night(N1)!.current?.dish.name === "Beef tacos",
);
check("the dinner that was turned down is still on record", night(N1)!.proposals.length === 2);
check("with the person's words", night(N1)!.answers[0]?.said === "no fish tonight");
check("an agreed dinner is never texted", textDue(night(N1), at(N1, "15:01"), GRACE_MIN) === null);
// Even one that somehow carries a message and a time: yes means they know.
const N1b = "2026-01-12";
journal(
  "t",
  [
    {
      kind: "proposed",
      night: N1b,
      dish: dish("Agreed stew"),
      by: A,
      agreed: true,
      text: "Stew tonight.",
      sendAt: iso(N1b, "15:00"),
    },
  ],
  iso(N1b, "09:00"),
);
check(
  "an agreed dinner with a message on it is still not texted",
  textDue(night(N1b), at(N1b, "15:01"), GRACE_MIN) === null,
);

const N2 = "2026-01-14";
journal(
  "t",
  [
    {
      kind: "proposed",
      night: N2,
      dish: dish("Pork chops"),
      by: "edmund",
      text: "Pork chops tonight.",
      sendAt: iso(N2, "15:00"),
    },
  ],
  iso(N2, "05:15"),
);
journal(
  "t",
  [{ kind: "answer", night: N2, who: A, said: "nope", verdict: "no" }],
  iso(N2, "09:00"),
);
check("a no with nothing after it leaves nothing standing", night(N2)!.current === null);
check("so nothing is texted", textDue(night(N2), at(N2, "15:01"), GRACE_MIN) === null);

const N3 = "2026-01-15";
journal(
  "t",
  [
    {
      kind: "proposed",
      night: N3,
      dish: dish("Chili"),
      by: "edmund",
      text: "Chili tonight.",
      sendAt: iso(N3, "15:00"),
    },
  ],
  iso(N3, "05:15"),
);
journal(
  "t",
  [{ kind: "outcome", night: N3, what: "out", who: A, said: "we're going out" }],
  iso(N3, "10:00"),
);
check("a night they are eating out has nothing standing", night(N3)!.current === null);
check("and its text is not sent", textDue(night(N3), at(N3, "15:01"), GRACE_MIN) === null);
journal(
  "t",
  [{ kind: "proposed", night: N3, dish: dish("Soup"), by: A, agreed: true }],
  iso(N3, "16:00"),
);
check("a dinner recorded after that reopens the night", night(N3)!.current?.dish.name === "Soup");
check("and the earlier outcome no longer closes it", night(N3)!.outcome === null);

/* ── history the journal never held ──────────────────────────────────────── */

section("nights read out of the ledger and the standing text's picks");
const pick = night("2026-01-06")!;
check(
  "a pick of the standing text is a proposal the formula made",
  pick.proposals[0]?.by === "formula",
);
check("under the recipe's own name", pick.proposals[0]?.dish.name === "Shrimp bowls");
check("and it is not a recorded proposal", !recorded(pick.proposals[0]!));

const D = "2026-01-08";
const plan = (id: string, meal: string) => ({
  id,
  meal,
  when: "tonight",
  lines: [],
  created: iso(D, "14:00"),
});
append("t", [
  {
    op: "plan",
    item: null,
    plan: plan("p1", "Cajun chicken rigatoni (no yogurt)"),
    ts: iso(D, "14:00"),
  },
]);
append("t", [
  {
    op: "plan_void",
    item: null,
    plan_id: "p1",
    why: "Alex said no chicken again",
    ts: iso(D, "14:10"),
  },
]);
append("t", [{ op: "plan", item: null, plan: plan("p2", "Beef stew"), ts: iso(D, "14:20") }]);
append("t", [
  { op: "plan_void", item: null, plan_id: "p2", why: "wrong amounts", ts: iso(D, "14:30") },
]);
append("t", [{ op: "plan", item: null, plan: plan("p3", "Beef stew"), ts: iso(D, "14:31") }]);
append("t", [
  { op: "plan_done", item: null, plan_id: "p3", why: "Beef stew", ts: iso(D, "19:30") },
]);
append("t", [
  { op: "plan", item: null, plan: plan("p4", "Crinkle cookies (half batch)"), ts: iso(D, "20:00") },
]);
const derived = night(D)!;
check("a ledger plan is a proposal on the day it was written", derived.proposals.length === 3);
check(
  "named as it was typed, and tied to the recipe it extends",
  derived.proposals[0]?.dish.name === "Cajun chicken rigatoni (no yogurt)" &&
    derived.proposals[0]?.dish.recipe === "cajun-chicken-rigatoni",
);
check(
  "the reason a plan was dropped is what was said back",
  derived.answers.some((a) => a.said === "Alex said no chicken again"),
);
check(
  "but not when the same dish was reopened: that corrects a quantity",
  !derived.answers.some((a) => a.said === "wrong amounts"),
);
check(
  "a confirmed plan is the night's outcome",
  derived.outcome?.what === "cooked" && derived.outcome.dish?.name === "Beef stew",
);
check(
  "a plan for dessert is not a dinner",
  !derived.proposals.some((p) => /cookies/i.test(p.dish.name)),
);

const C = "2026-01-09";
append("t", [
  {
    op: "plan",
    item: null,
    plan: { ...plan("p9", "Fish tacos"), created: iso(C, "12:00") },
    ts: iso(C, "12:00"),
  },
]);
journal(
  "t",
  [{ kind: "proposed", night: C, dish: dish("Fish tacos"), by: A, agreed: true, plan: "p9" }],
  iso(C, "12:00"),
);
check("a plan the journal already names is counted once", night(C)!.proposals.length === 1);

/* ── a recorded dinner whose plan is closed somewhere else ───────────────── */

section("how a recorded dinner ended, read from the ledger");
// The "we made it" button on a recipe page writes the ledger and nothing else.
const planOn = (id: string, meal: string, day: string, hhmm: string) =>
  append("t", [
    {
      op: "plan",
      item: null,
      plan: { id, meal, when: "tonight", lines: [], created: iso(day, hhmm) },
      ts: iso(day, hhmm),
    },
  ]);
const agreedOn = (day: string, name: string, planId: string, hhmm: string) =>
  journal(
    "t",
    [{ kind: "proposed", night: day, dish: dish(name), by: "edmund", agreed: true, plan: planId }],
    iso(day, hhmm),
  );
const L1 = "2026-02-02";
planOn("q1", "Shrimp bowls", L1, "13:00");
agreedOn(L1, "Shrimp bowls", "q1", "13:00");
check("an agreed dinner with an open plan has no ending yet", night(L1)!.outcome === null);
append("t", [
  { op: "plan_done", item: null, plan_id: "q1", why: "Shrimp bowls", ts: iso(L1, "19:10") },
]);
check(
  "confirmed from its page, the night ended with that dinner cooked",
  night(L1)!.outcome?.what === "cooked" && night(L1)!.outcome?.dish?.name === "Shrimp bowls",
);
check("and that ending counts as recorded", recorded(night(L1)!.outcome!));
check("with nothing left standing", night(L1)!.current === null);

const L2 = "2026-02-03";
planOn("q2", "Shrimp bowls", L2, "13:00");
agreedOn(L2, "Shrimp bowls", "q2", "13:00");
append("t", [
  {
    op: "plan_void",
    item: null,
    plan_id: "q2",
    why: "they got takeout",
    src: "plan",
    ts: iso(L2, "20:00"),
  },
]);
check(
  "dropped by the older tool, the night ended some other way, in the words given",
  night(L2)!.outcome?.what === "other" &&
    night(L2)!.outcome?.dish === null &&
    night(L2)!.outcome?.said === "they got takeout",
);

const L3 = "2026-02-04";
planOn("q3", "Shrimp bowls", L3, "13:00");
agreedOn(L3, "Shrimp bowls", "q3", "13:00");
append("t", [
  {
    op: "plan_void",
    item: null,
    plan_id: "q3",
    why: "replaced by Beef tacos",
    src: DINNER_SRC,
    ts: iso(L3, "14:00"),
  },
]);
journal(
  "t",
  [{ kind: "proposed", night: L3, dish: dish("Beef tacos"), by: "edmund", agreed: true }],
  iso(L3, "14:00"),
);
check(
  "the dinner tool's own drop is not an ending: the dinner that replaced it stands",
  night(L3)!.outcome === null && night(L3)!.current?.dish.name === "Beef tacos",
);

const L4 = "2026-02-05";
planOn("q4", "Shrimp bowls", L4, "13:00");
agreedOn(L4, "Shrimp bowls", "q4", "13:00");
append("t", [
  { op: "plan_void", item: null, plan_id: "q4", why: "wrong amounts", ts: iso(L4, "13:30") },
]);
planOn("q5", "Shrimp bowls", L4, "13:31");
check(
  "dropped and reopened for the same dish is a corrected quantity, not an ending",
  night(L4)!.outcome === null,
);

const L5 = "2026-02-09";
planOn("q6", "Shrimp bowls", L5, "13:00");
agreedOn(L5, "Shrimp bowls", "q6", "13:00");
journal(
  "t",
  [{ kind: "outcome", night: L5, what: "out", dish: null, who: A, said: "going out after all" }],
  iso(L5, "17:00"),
);
append("t", [
  { op: "plan_void", item: null, plan_id: "q6", why: "never made", ts: iso(L5, "21:00") },
]);
check(
  "the journal's own word on the night is not overwritten by the ledger's",
  night(L5)!.outcome?.what === "out" && night(L5)!.outcome?.said === "going out after all",
);

section("a plan that stands for a known dinner");
const L6 = "2026-02-10";
planOn("q7", "Shrimp bowls", L6, "11:00");
planOn("q8", "Crinkle cookies", L6, "11:05");
planOn("q9", "Something nobody wrote down", L6, "11:10");
const standing = night(L6)!.proposals;
check(
  "read from the ledger alone, it counts as the dinner they chose",
  standing.find((p) => p.dish.name === "Shrimp bowls")?.agreed === true,
);
check(
  "a plan for a dish with no page does not: it may not be dinner",
  standing.find((p) => p.dish.name === "Something nobody wrote down")?.agreed !== true,
);
check("and it is still not a recorded proposal", !standing.some((p) => recorded(p)));

/* ── when the text goes out ──────────────────────────────────────────────── */

section("when the text goes out");
const T = "2026-01-20";
const early = at(T, "05:15");
const base = { night: T, usual: "15:00", now: early };
const hm = (d: Date | null) =>
  d ? `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}` : null;

check(
  "with no eat time it is their usual time",
  hm(sendTimeFor({ ...base, eat: null, lead: 360 }).at) === "15:00",
);
check(
  "and the basis says what is missing",
  /no eat time/.test(sendTimeFor({ ...base, eat: null, lead: 360 }).basis),
);
check(
  "a quick dinner goes at the usual time",
  hm(sendTimeFor({ ...base, eat: "18:45", lead: 30 }).at) === "15:00",
);
const slow = sendTimeFor({ ...base, eat: "18:45", lead: 360 });
check("a six-hour dinner has to be started by 12:45", hm(slow.startBy) === "12:45");
check(`so its text goes ${HEADS_UP_MIN} minutes before that`, hm(slow.at) === "12:30");
check(
  "an all-day dinner is never texted before the earliest hour",
  hm(sendTimeFor({ ...base, eat: "18:45", lead: 720 }).at) === EARLIEST_SEND.replace(/^0/, ""),
);
check(
  "a time already past sends now, not in the past",
  sendTimeFor({ ...base, now: at(T, "16:10"), eat: null, lead: 30 }).at?.getTime() ===
    at(T, "16:10").getTime(),
);
check(
  "a dinner that cannot be ready in time says when it would be",
  hm(sendTimeFor({ ...base, now: at(T, "14:00"), eat: "18:45", lead: 360 }).landsLate) === "20:00",
);
check(
  "a night with no standing text sends nothing",
  sendTimeFor({ ...base, usual: null, eat: "18:45", lead: 30 }).at === null,
);
check(
  "unless a time was asked for",
  hm(sendTimeFor({ ...base, usual: null, eat: null, lead: null, override: "11:30" }).at) ===
    "11:30",
);

/* ── counting how the dinners went ───────────────────────────────────────── */

section("the read-out");

const { dinnerReadout, readoutLines } = await import("../src/readout.ts");
const prop = (id: string, night: string, name: string, by: string, more: object = {}) =>
  ({
    id,
    ts: `${night}T10:00:00+00:00`,
    kind: "proposed",
    night,
    dish: { name },
    by,
    ...more,
  }) as never;
const ans = (id: string, night: string, verdict: string, proposal: string | null) =>
  ({
    id,
    ts: `${night}T12:00:00+00:00`,
    kind: "answer",
    night,
    said: "x",
    verdict,
    proposal,
  }) as never;
const end = (id: string, night: string, what: string, name?: string) =>
  ({
    id,
    ts: `${night}T23:00:00+00:00`,
    kind: "outcome",
    night,
    what,
    dish: name ? { name } : null,
  }) as never;
const sentTo = (id: string, night: string, proposal: string) =>
  ({ id, ts: `${night}T15:00:00+00:00`, kind: "sent", night, proposal, to: ["a"] }) as never;
const eve = (night: string, o: object) =>
  ({
    night,
    proposals: [],
    current: null,
    sent: [],
    unsent: [],
    answers: [],
    outcome: null,
    ...o,
  }) as never;
const counted = dinnerReadout([
  // Kept: the first choice was cooked.
  eve("2026-02-01", {
    proposals: [prop("a1", "2026-02-01", "Fish tacos", "edmund")],
    sent: [sentTo("s1", "2026-02-01", "a1")],
    outcome: end("o1", "2026-02-01", "cooked", "Fish tacos"),
  }),
  // Not kept: turned down, a second choice agreed and cooked.
  eve("2026-02-02", {
    proposals: [
      prop("b1", "2026-02-02", "Chicken soup", "edmund"),
      prop("b2", "2026-02-02", "Beef tacos", "edmund", { agreed: true }),
    ],
    answers: [ans("n1", "2026-02-02", "no", "b1"), ans("y1", "2026-02-02", "yes", "b2")],
    outcome: end("o2", "2026-02-02", "cooked", "Beef tacos"),
  }),
  // Silent: put forward, texted, nothing heard.
  eve("2026-02-03", {
    proposals: [prop("c1", "2026-02-03", "Shrimp bowls", "edmund")],
    sent: [sentTo("s3", "2026-02-03", "c1")],
  }),
  // The fallback's night.
  eve("2026-02-04", { proposals: [prop("d1", "2026-02-04", "Chicken and waffles", "formula")] }),
  // Out to eat after a suggestion.
  eve("2026-02-05", {
    proposals: [prop("e1", "2026-02-05", "Salmon rice", "edmund")],
    outcome: end("o5", "2026-02-05", "out"),
  }),
  // Worked out from an older plan: not on the journal, not counted.
  eve("2026-02-06", { proposals: [prop("plan:x", "2026-02-06", "Cookies", "edmund")] }),
]);
check(
  "nights on the journal are counted, older plans are not",
  counted.nights === 5 && counted.suggested === 4 && counted.formula === 1,
);
check("texts are counted by night", counted.texted === 2);
check(
  "a night nobody spoke about is silent, not a success",
  counted.silent === 1 && counted.heardBack === 3,
);
check(
  "the first choice counts as kept only when it was agreed to or cooked",
  counted.firstKept === 1 && counted.turnedDown === 1,
);
check("how the nights ended", counted.cooked === 2 && counted.otherwise === 1);
check(
  "the first choice's protein is tallied",
  JSON.stringify(counted.proteins) ===
    JSON.stringify([
      ["fish", 2],
      ["chicken", 1],
      ["shrimp", 1],
    ]),
);
const { served } = await import("../src/variety.ts");
check(
  "a night they made something else, unnamed, is not counted as the dish put forward",
  served([
    eve("2026-02-07", {
      proposals: [prop("f1", "2026-02-07", "Chicken soup", "edmund")],
      outcome: end("o7", "2026-02-07", "other"),
    }),
  ]).length === 0,
);
check(
  "named, it is counted as what they made",
  served([
    eve("2026-02-08", {
      proposals: [prop("g1", "2026-02-08", "Chicken soup", "edmund")],
      outcome: end("o8", "2026-02-08", "other", "Beef tacos"),
    }),
  ])[0]?.dish.name === "Beef tacos",
);
check(
  "the lines give the sample size with the rate",
  readoutLines(counted).some((l) => l.includes("1 of 3 nights heard back from")),
);
check(
  "and say so when nothing has been heard",
  readoutLines(dinnerReadout([])).some((l) => /Nothing to count yet/.test(l)),
);

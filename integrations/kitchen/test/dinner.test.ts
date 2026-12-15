/**
 * Recording a night's dinner, through the tools the model calls.
 *
 * What these hold:
 *
 *   - a suggestion is never refused for a missing ingredient, and says what
 *     the ledger lacks;
 *   - nothing comes off the shelves until somebody says the dinner was made;
 *   - a change of mind keeps the person's words where the next brief reads
 *     them, and drops the plan it replaces;
 *   - the text is timed from when they eat and how long the dish takes;
 *   - a run of the same protein, or the same dish again, is said out loud at
 *     the moment of choosing.
 *
 * Runs against a scratch KITCHEN_DIR.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-dinner-"));
process.env.KITCHEN_DIR = BASE;
mkdirSync(join(BASE, "tenants", "t", "cookbook"), { recursive: true });
const A = "imessage:dm:+15550100001";
const B = "imessage:dm:+15550100004";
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
        site: { url: "https://kitchen.example.com/t/index.html?key=k" },
        dinners: [
          {
            id: "d1",
            at: "15:00",
            days: [],
            to: [A, B],
            meal: "dinner",
            on: true,
            created: "2026-01-01T00:00:00+00:00",
          },
        ],
      },
    },
  }),
);
const recipe = (id: string, name: string, minutes: number, needs: Array<[string, number | null]>) =>
  writeFileSync(
    join(BASE, "tenants", "t", "cookbook", `${id}.json`),
    JSON.stringify({
      id,
      base: null,
      name,
      desc: "",
      minutes,
      serves: 2,
      needs,
      ingredients: [],
      steps: [],
      cat: "dinner",
      built: "2026-01-01T00:00:00+00:00",
    }),
  );
recipe("garlic-shrimp-bowls", "Garlic shrimp bowls", 25, [
  ["shrimp", 1],
  ["rice", null],
  ["limes", 2],
]);
recipe("slow-cooker-beef", "Slow cooker beef", 360, [
  ["chuck-roast", 1],
  ["rice", null],
]);

const { append, fold, openPlans } = await import("../src/store.ts");
const { recordDinner } = await import("../src/dinner.ts");
const { clockOn, evenings, textDue } = await import("../src/evenings.ts");
const { GRACE_MIN } = await import("../src/schedules.ts");
const { tonightBrief } = await import("../src/brief.ts");
const { say } = await import("../src/said.ts");
const { getAccount } = await import("../src/accounts.ts");
const { dayTools } = await import("../tools/day.ts");

import { check, section } from "./harness.ts";

append("t", [
  {
    op: "add",
    item: "shrimp",
    qty: 2,
    unit: "bag",
    fields: { name: "Shrimp", cat: "seafood", loc: "freezer" },
  },
  {
    op: "add",
    item: "rice",
    unit: "bag",
    fields: { name: "White rice", cat: "pantry", loc: "pantry", level: "full" },
  },
  {
    op: "add",
    item: "chuck-roast",
    qty: 1,
    unit: "ct",
    fields: { name: "Chuck roast", cat: "meat", loc: "fridge" },
  },
]);

const acct = () => getAccount("t")!;
const at = (day: string, hhmm: string) => clockOn(day, hhmm)!;
const night = (n: string) => evenings("t", { acct: acct() }).get(n)!;
const hm = (iso: string | null | undefined) => {
  if (!iso) return null;
  const d = new Date(iso);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const shrimp = {
  name: "Garlic shrimp bowls",
  recipe: "garlic-shrimp-bowls",
  protein: "shrimp",
  format: "rice or grain bowl",
};
const beef = {
  name: "Slow cooker beef",
  recipe: "slow-cooker-beef",
  protein: "beef",
  format: "soup or stew",
};

/* ── a suggestion ────────────────────────────────────────────────────────── */

section("putting a dinner forward");
const N1 = "2026-01-13";
const morning = at(N1, "05:15");
const r1 = recordDinner(
  "t",
  {
    action: "suggest",
    night: N1,
    dish: shrimp,
    text: "Tonight: garlic shrimp bowls, 25 minutes.",
    by: "edmund",
  },
  morning,
);
check("a dish short an ingredient is recorded, not refused", !r1.isError);
check("the answer says what the ledger lacks", /ledger has none of: limes/i.test(r1.text));
check("a main that is in the house draws no remark", !/^House:/m.test(r1.text));
check("and when the text goes", /goes to Alex and Sam at 3:00 pm/.test(r1.text));
check("and why it is the usual time", /no eat time is on record/.test(r1.text));
check("and what is still to ask", /Still to ask them/.test(r1.text));
check(
  "the page link is added to the text",
  /recipe\/garlic-shrimp-bowls\.html/.test(night(N1).current?.text ?? ""),
);
check("a suggestion opens no plan", Object.keys(openPlans("t")).length === 0);
check("and takes nothing off the shelves", fold("t").shrimp?.qty === 2);
check(
  "its text is due at their usual time",
  textDue(night(N1), at(N1, "15:05"), GRACE_MIN) !== null,
);

const bad = recordDinner(
  "t",
  { action: "suggest", night: N1, dish: { ...shrimp, recipe: "no-such-dish" }, by: "edmund" },
  morning,
);
check("a recipe id that names nothing is refused", bad.isError);
check("and writes nothing", night(N1).proposals.length === 1);

/* ── a long dinner before anybody has said when they eat ─────────────────── */

section("a long dinner with no eat time on record");
// A night long before the others, so it is in nobody's run of recent dinners.
const N0 = "2025-11-04";
const long0 = recordDinner(
  "t",
  {
    action: "suggest",
    night: N0,
    dish: beef,
    lead_minutes: 360,
    text: "Tonight: slow cooker beef.",
    by: "edmund",
  },
  at(N0, "05:15"),
);
check("it is recorded, at their usual time", /at 3:00 pm \(their usual time/.test(long0.text));
check(
  "and the answer says the text was not moved, and when dinner would land",
  /No eat time is on record, so this text was not moved earlier\. Sent at 3:00 pm and started at once, it is on the table about 9:00 pm/.test(
    long0.text,
  ),
);
check("and how to move it", /record it again with send_at/.test(long0.text));
check("a quick dinner draws no such line", !/was not moved earlier/.test(r1.text));
const moved0 = recordDinner(
  "t",
  {
    action: "suggest",
    night: N0,
    dish: beef,
    lead_minutes: 360,
    send_at: "11:45",
    text: "Tonight: slow cooker beef. Start it by noon.",
    by: "edmund",
  },
  at(N0, "05:20"),
);
check(
  "given a time, the text goes then and nothing more is said about it",
  /at 11:45 am \(the time you gave\)/.test(moved0.text) &&
    !/was not moved earlier/.test(moved0.text),
);
check(
  "a dinner of exactly an hour and a half is not a long one",
  !/was not moved earlier/.test(
    recordDinner(
      "t",
      { action: "suggest", night: N0, dish: beef, lead_minutes: 90, text: "Beef.", by: "edmund" },
      at(N0, "05:25"),
    ).text,
  ) &&
    /was not moved earlier/.test(
      recordDinner(
        "t",
        { action: "suggest", night: N0, dish: beef, lead_minutes: 91, text: "Beef.", by: "edmund" },
        at(N0, "05:30"),
      ).text,
    ),
);
check(
  "a dinner recorded with no message gets the plain line at that time, so it is said then too",
  /was not moved earlier/.test(
    recordDinner(
      "t",
      { action: "suggest", night: N0, dish: beef, lead_minutes: 360, by: "edmund" },
      at(N0, "05:35"),
    ).text,
  ),
);
check(
  "a dinner they already agreed to is not texted, so there is nothing to move",
  !/was not moved earlier/.test(
    recordDinner(
      "t",
      {
        action: "agreed",
        night: N0,
        dish: { name: "Six-hour bone broth", protein: "other", format: "soup or stew" },
        lead_minutes: 360,
        because: { who: A, said: "broth tonight" },
        by: A,
      },
      at(N0, "05:40"),
    ).text,
  ),
);

/* ── a change of mind ────────────────────────────────────────────────────── */

section("a change of mind");
const r2 = recordDinner(
  "t",
  {
    action: "agreed",
    night: N1,
    dish: beef,
    because: { who: A, said: "no shrimp, do the beef" },
    by: A,
    session: A,
  },
  at(N1, "09:00"),
);
check("the replacement is what stands", night(N1).current?.dish.name === "Slow cooker beef");
check("the answer says what it replaced", /replaces Garlic shrimp bowls/.test(r2.text));
check(
  "their words are kept on the night",
  night(N1).answers.some((a) => a.said === "no shrimp, do the beef"),
);
check("an agreed dinner opens the plan", Object.keys(openPlans("t")).length === 1);
check("still with nothing off the shelves", fold("t")["chuck-roast"]?.qty === 1);
check("and is not texted", textDue(night(N1), at(N1, "15:05"), GRACE_MIN) === null);
check(
  "the next brief reads the words back",
  /no shrimp, do the beef/.test(tonightBrief("t", acct(), { now: at("2026-01-14", "05:15") }).text),
);

/* ── cooked ──────────────────────────────────────────────────────────────── */

section("somebody says it was made");
const r3 = recordDinner(
  "t",
  { action: "cooked", night: N1, because: { who: B, said: "it was great" }, by: "edmund" },
  at(N1, "20:00"),
);
check("the dinner on record is the one cooked", /they made Slow cooker beef/.test(r3.text));
check("its plan is closed", Object.keys(openPlans("t")).length === 0);
check("and the roast is off the shelves", fold("t")["chuck-roast"]?.gone === true);
check("rice, which nobody counts, is not marked finished", fold("t").rice?.gone === false);
check("the night's outcome is cooked", night(N1).outcome?.what === "cooked");

/* ── timing ──────────────────────────────────────────────────────────────── */

section("the text is timed from when they eat");
say(
  "t",
  { topic: "eat_time", text: "we eat at 6:45", value: "18:45", who: A },
  "2026-01-13T21:00:00+00:00",
);
const N2 = "2026-01-14";
const r4 = recordDinner(
  "t",
  {
    action: "suggest",
    night: N2,
    dish: beef,
    text: "Slow cooker beef tonight: on low by 12:45.",
    by: "edmund",
  },
  at(N2, "05:15"),
);
check(
  "a six-hour dinner is texted before it has to start",
  hm(night(N2).current?.sendAt) === "12:30",
);
check("and the answer says so", /started by 12:45 pm/.test(r4.text));
check(
  "with an eat time on record nothing is said about a missing one",
  !/No eat time is on record/.test(r4.text),
);
check(
  "the usual time is too late for it to be due",
  textDue(night(N2), at(N2, "15:05"), GRACE_MIN) === null,
);
check("it is due at half past twelve", textDue(night(N2), at(N2, "12:31"), GRACE_MIN) !== null);

const late = recordDinner(
  "t",
  { action: "suggest", night: "2026-01-15", dish: beef, by: "edmund" },
  at("2026-01-15", "14:00"),
);
check(
  "a dinner that cannot be ready in time says when it would be",
  /ready about 8:00 pm/.test(late.text),
);
check(
  "with no text given, it says they get a plain line at the usual time",
  /gave no text/.test(late.text) && /plain line/.test(late.text) && /3:00 pm/.test(late.text),
);
const tooLate = recordDinner(
  "t",
  { action: "suggest", night: "2026-01-16", dish: beef, by: "edmund" },
  at("2026-01-16", "19:00"),
);
check(
  "and once the usual time has gone, that nothing will be sent",
  /nothing will be sent/.test(tooLate.text) && !/plain line/.test(tooLate.text),
);

/* ── off ─────────────────────────────────────────────────────────────────── */

section("dinner is off");
recordDinner(
  "t",
  {
    action: "off",
    night: N2,
    what: "out",
    because: { who: B, said: "we're going out" },
    by: "edmund",
  },
  at(N2, "10:00"),
);
check(
  "a night they are eating out has no text",
  textDue(night(N2), at(N2, "12:31"), GRACE_MIN) === null,
);
check("and says so on the record", night(N2).outcome?.what === "out");

/* ── variety and goals ───────────────────────────────────────────────────── */

section("a run of the same thing is said out loud");
for (const d of ["2026-01-16", "2026-01-17"]) {
  recordDinner(
    "t",
    {
      action: "suggest",
      night: d,
      dish: { ...shrimp, name: `Shrimp tacos ${d}`, recipe: null },
      by: "edmund",
    },
    at(d, "05:15"),
  );
}
const third = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-01-18",
    dish: shrimp,
    also: [{ name: "Shrimp scampi", protein: "shrimp", format: "pasta or noodles" }],
    by: "edmund",
  },
  at("2026-01-18", "05:15"),
);
check(
  "a third shrimp dinner in a row is named as one",
  /Variety: Shrimp would make 3 of the last/.test(third.text),
);
check(
  "a dish offered before says when, and that nobody cooked it",
  /This same dish was put forward 1 time.*\(01-13\).*cooked none/.test(third.text),
);
check(
  "and what was said back when it was turned down",
  /Said back then: "no shrimp, do the beef"/.test(third.text),
);
check(
  "a second option of the same kind is called out",
  /Shrimp scampi is shrimp as well/.test(third.text),
);
const fresh = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-01-19",
    dish: {
      name: "Turkey lettuce wraps",
      protein: "turkey",
      format: "tacos or wraps",
      protein_g: 44,
      kcal: 520,
    },
    by: "edmund",
  },
  at("2026-01-19", "05:15"),
);
check("a different kind of dinner draws no variety note", !/Variety:/.test(fresh.text));
const stew = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-01-19",
    dish: { name: "Turkey chili", protein: "turkey", format: "soup or stew" },
    by: "edmund",
  },
  at("2026-01-19", "05:20"),
);
check(
  "a third stew in the run is named by its format",
  /Variety: Soup or stew would be 3 of the last/.test(stew.text),
);
check("a night they ate out does not count toward the run", !/4 of the last/.test(stew.text));

say(
  "t",
  { topic: "goal", text: "higher protein, we started working out", who: A },
  "2026-01-19T12:00:00+00:00",
);
const fit = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-01-20",
    dish: {
      name: "Turkey burgers",
      protein: "turkey",
      format: "sandwich or burger",
      protein_g: 48,
      kcal: 560,
    },
    by: "edmund",
  },
  at("2026-01-20", "05:15"),
);
check(
  "with a goal on record the answer reads it back",
  /Their goal: "higher protein, we started working out"/.test(fit.text),
);
check("beside what the dinner was put at", /48 g protein and 560 kcal/.test(fit.text));
const brief = tonightBrief("t", acct(), { now: at("2026-01-21", "05:15") }).text;
check(
  "the brief leads with what they are aiming for",
  /WHAT THEY ARE AIMING FOR[\s\S]*higher protein, we started working out/.test(brief),
);
check(
  "and counts the run by protein",
  /Main protein over \d+ nights? with a dinner on record: .*shrimp 3/.test(brief),
);
check("and names what has been missing", /Not once in that time: .*fish/.test(brief));

// A dinner whose main is not in the house is said to start with a shop.
const noFish = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-02-10",
    dish: { name: "Blackened cod", protein: "fish", format: "skillet or stir-fry" },
    by: "edmund",
  },
  at("2026-02-10", "05:15"),
);
check(
  "a main the ledger has none of is said to start with a shop, with what is in the house",
  /^House: no fish is on the ledger, so this dinner starts with a shop for its main\. Mains in the house now: .*shrimp/m.test(
    noFish.text,
  ) && !noFish.isError,
);
const beefBefore = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-02-11",
    dish: { name: "Pot roast", protein: "beef", format: "soup or stew" },
    by: "edmund",
  },
  at("2026-02-11", "05:15"),
);
check(
  "an item that has been used up does not count as in the house",
  fold("t")["chuck-roast"]?.gone === true &&
    /^House: no beef is on the ledger/m.test(beefBefore.text),
);
append("t", [
  {
    op: "add",
    item: "top-sirloin",
    qty: 1,
    unit: "ct",
    fields: { name: "Top sirloin (2 lb)", cat: "meat", loc: "fridge" },
  },
]);
const cut = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-02-11",
    dish: { name: "Pot roast", protein: "beef", format: "soup or stew" },
    by: "edmund",
  },
  at("2026-02-11", "13:00"),
);
check("a cut named without its animal counts (sirloin is beef)", !/^House:/m.test(cut.text));
const veg = recordDinner(
  "t",
  {
    action: "suggest",
    night: "2026-02-12",
    dish: { name: "Mushroom risotto", protein: "meatless", format: "pasta or noodles" },
    by: "edmund",
  },
  at("2026-02-12", "05:15"),
);
check("a meatless dinner draws no remark about a main", !/^House:/m.test(veg.text));

// The run set against the house: variety that ignores the house is a shop.
const { houseVarietyLines, mainsInHouse, tally: tallyOf } = await import("../src/variety.ts");
const mains = mainsInHouse([
  { name: "Tilapia fillets", cat: "seafood" },
  { name: "Thin sliced chicken breasts (frozen, 10 lb)", cat: "meat" },
  { name: "Chicken broth", cat: "pantry" },
  { name: "Wide egg noodles", cat: "pantry" },
  { name: "Eggs", cat: "dairy" },
  { name: "Cheddar", cat: "dairy" },
]);
check(
  "mains in the house are read from meat, seafood and eggs, not from broth or noodles",
  JSON.stringify(mains) ===
    JSON.stringify([
      ["chicken", ["Thin sliced chicken breasts (frozen, 10 lb)"]],
      ["fish", ["Tilapia fillets"]],
      ["eggs", ["Eggs"]],
    ]),
);
const ran = tallyOf([
  { night: "2026-01-10", dish: { name: "Chicken tacos" }, protein: "chicken", cooked: true },
  { night: "2026-01-11", dish: { name: "Chicken soup" }, protein: "chicken", cooked: true },
  { night: "2026-01-12", dish: { name: "Shrimp bowls" }, protein: "shrimp", cooked: true },
]);
const hv = houseVarietyLines(
  ran,
  mains.filter(([p]) => p !== "eggs"),
  mains.filter(([p]) => p === "eggs"),
).join("\n");
check(
  "a protein in the house they have not had is where to start",
  /In the house and not had in that time: fish\. Start there\./.test(hv),
);
check(
  "one they have not had and do not have is a shop, not tonight",
  /not in the house, so a shop first: .*beef/.test(hv) && !/shop first: [^.]*fish/.test(hv),
);
check(
  "one that may be in the house is asked about, not called a shop",
  /Mains to ask about before relying on them: eggs \(Eggs\)/.test(hv) &&
    !/shop first: [^.]*eggs/.test(hv),
);
const allHad = houseVarietyLines(
  tallyOf([
    { night: "2026-01-10", dish: { name: "Chicken tacos" }, protein: "chicken", cooked: true },
    { night: "2026-01-11", dish: { name: "Fish tacos" }, protein: "fish", cooked: true },
    { night: "2026-01-12", dish: { name: "Chicken soup" }, protein: "chicken", cooked: true },
  ]),
  mains.filter(([p]) => p !== "eggs"),
  [],
).join("\n");
check(
  "when everything in the house has been had, it names the least and asks for another format",
  /least often: fish \(1\), chicken \(2\)\. Change the format and the cuisine/.test(allHad),
);
check(
  "the brief carries those lines",
  /Mains in the house, by protein: /.test(brief) &&
    /In the house and not had|least often/.test(brief),
);
check("and shows the grams put on a dinner", /Turkey burgers, 48 g protein/.test(brief));

/* ── a yes ───────────────────────────────────────────────────────────────── */

section("saying yes to the dinner that stands");
const N9 = "2026-03-10";
recordDinner(
  "t",
  {
    action: "suggest",
    night: N9,
    dish: shrimp,
    text: "Tonight: garlic shrimp bowls.",
    by: "edmund",
  },
  at(N9, "05:15"),
);
const stood = night(N9).current!.id;
const ry = recordDinner(
  "t",
  {
    action: "agreed",
    night: N9,
    dish: shrimp,
    because: { who: A, said: "yes do that" },
    by: A,
    session: A,
  },
  at(N9, "15:30"),
);
check(
  "their words are recorded as a yes to that dinner",
  night(N9).answers.some(
    (a) => a.verdict === "yes" && a.proposal === stood && a.said === "yes do that",
  ),
);
check("the answer does not say the dinner replaced itself", !/replaces/.test(ry.text));
check("and it is still what stands", night(N9).current?.dish.name === "Garlic shrimp bowls");
const { dinnerReadout } = await import("../src/readout.ts");
check(
  "the read-out counts that first choice as kept",
  dinnerReadout([night(N9)]).firstKept === 1 && dinnerReadout([night(N9)]).turnedDown === 0,
);
const N10 = "2026-03-11";
recordDinner("t", { action: "suggest", night: N10, dish: shrimp, by: "edmund" }, at(N10, "05:15"));
recordDinner(
  "t",
  { action: "agreed", night: N10, dish: shrimp, by: A, session: A },
  at(N10, "12:00"),
);
check(
  "agreed with no words on record is still a night heard back from",
  dinnerReadout([night(N10)]).silent === 0 && dinnerReadout([night(N10)]).firstKept === 1,
);

const N11 = "2026-03-12";
recordDinner(
  "t",
  { action: "agreed", night: N11, dish: shrimp, by: A, session: A },
  at(N11, "12:00"),
);
const openedFor = night(N11).current?.plan ?? null;
recordDinner(
  "t",
  {
    action: "agreed",
    night: N11,
    dish: beef,
    because: { who: A, said: "beef instead" },
    by: A,
    session: A,
  },
  at(N11, "13:00"),
);
check("an agreed dinner with food on the ledger opens a plan", openedFor !== null);
check(
  "changing it drops that plan without ending the night",
  !!openedFor &&
    !openPlans("t")[openedFor] &&
    night(N11).outcome === null &&
    night(N11).current?.dish.name === "Slow cooker beef",
);

/* ── through the tools ───────────────────────────────────────────────────── */

section("the tools the model calls");
const tools = dayTools({
  sessionKey: A,
  chatGuids: [],
  config: { kitchen: { enabled: true, dir: BASE } },
} as never);
const call = async (name: string, args: Record<string, unknown>) => {
  const res = (await tools.find((t) => t.name === name)!.handler(args as never)) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };
  return { text: res.content[0]!.text, isError: Boolean(res.isError) };
};
const names = tools.map((t) => t.name).join(",");
check("three tools", names === "kitchen_brief,kitchen_dinner,kitchen_household");

const briefed = await call("kitchen_brief", {});
check("the brief reads without arguments", !briefed.isError && /TONIGHT SO FAR/.test(briefed.text));
const said = await call("kitchen_household", {
  action: "say",
  topic: "note",
  text: "Sam does not like soft mushrooms",
  who: "Sam",
});
check(
  "a statement names the person who said it",
  /Sam said "Sam does not like soft mushrooms"/.test(said.text),
);
const mine = await call("kitchen_household", {
  action: "say",
  topic: "note",
  text: "I am home by 5 on Tuesdays",
});
check("with nobody named it is the person whose chat this is", /Alex said/.test(mine.text));
const shown = await call("kitchen_household", { action: "show" });
check(
  "show lists what was said",
  /soft mushrooms/.test(shown.text) && /home by 5/.test(shown.text),
);
const asked = await call("kitchen_household", { action: "asked", key: "no-such-question" });
check(
  "marking a question that is not open is refused, with the open ones",
  asked.isError && /Open:/.test(asked.text),
);
const openKey = /Open: ([a-z_:]+)/.exec(asked.text)?.[1] ?? "";
const marked = await call("kitchen_household", { action: "asked", key: openKey });
check(
  "marking an open one says how long it rests",
  !!openKey && !marked.isError && /It rests for 7 days now/.test(marked.text),
);
check(
  "and the list of what is still to ask says which are resting",
  /Last asked \d{4}-\d{2}-\d{2}, no answer yet: resting until \d{4}-\d{2}-\d{2}\./.test(
    (await call("kitchen_household", { action: "show" })).text,
  ),
);
const viaTool = await call("kitchen_dinner", {
  action: "agreed",
  dish: {
    name: "Garlic shrimp bowls",
    recipe: "garlic-shrimp-bowls",
    protein: "shrimp",
    format: "rice or grain bowl",
  },
  because: { said: "do the shrimp bowls tonight" },
});
check(
  "a dinner a person asked for is recorded as theirs",
  !viaTool.isError && /\(agreed\)/.test(viaTool.text),
);
const lines = readFileSync(join(BASE, "tenants", "t", "journal.jsonl"), "utf8")
  .trim()
  .split("\n");
const lastProposed = lines
  .map((l) => JSON.parse(l))
  .filter((e) => e.kind === "proposed")
  .at(-1);
check("by the person in the chat", lastProposed.by === A && lastProposed.session === A);
const wrongDay = await call("kitchen_dinner", { action: "off", what: "out", night: "tomorrow" });
check("a night that is not a date is refused", wrongDay.isError);

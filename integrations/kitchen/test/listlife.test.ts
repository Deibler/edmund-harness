/**
 * How long a shopping line lives.
 *
 * A list fails by being ignored. On 2026-12-15 one household's list had 36
 * lines: 23 written, none of them bought on any of the two to eight shopping
 * trips made since it was written, seven of them ingredients for two dinners
 * seven weeks past, and nine staples of which seven had been "out" through
 * five to eleven trips. Nothing took a line off but a tick on the page or a
 * receipt naming that exact item, and the tool that wrote lines had no way to
 * remove one. What is held here:
 *
 *   - the kitchen's own line leaves once its dinner night has passed, after
 *     three trips that passed it by, or after three weeks;
 *   - a line a person asked for never leaves that way, and is named as
 *     something to ask about instead;
 *   - a staple three trips have passed by goes back to being a question;
 *   - a receipt takes off a line written in a shopper's words;
 *   - a line somebody took off is remembered, so it is not written straight
 *     back without a word.
 *
 * Runs against a scratch KITCHEN_DIR.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-listlife-"));
process.env.KITCHEN_DIR = BASE;
const A = "imessage:dm:+15550100021";
const household = (members: string[] = []) => ({
  name: "Test",
  created: "2026-01-01T00:00:00Z",
  members,
});
for (const id of ["ll", "old", "st", "rc", "tl"]) {
  mkdirSync(join(BASE, "tenants", id), { recursive: true });
}
writeFileSync(
  join(BASE, "tenants.json"),
  JSON.stringify({
    version: 1,
    tenants: {
      ll: household(),
      old: household(),
      st: household(),
      rc: household(),
      tl: household([A]),
    },
  }),
);

const { append, fold } = await import("../src/store.ts");
const { PASSED_OVER_TRIPS, cameHome, lapsed, settleAfterPurchase, shopping, writtenTarget } =
  await import("../src/shopping.ts");
const { HOUSEHOLD, KITCHEN, addToList, readList, removeFromList } = await import("../src/list.ts");
const { setDisposition } = await import("../src/restock.ts");
const { heldText, shoppingTools } = await import("../tools/shopping.ts");

import { check, section } from "./harness.ts";

/** A local wall-clock moment, so the file means the same in any timezone. */
const at = (day: string, hour = 12) => new Date(`${day}T${String(hour).padStart(2, "0")}:00:00`);
const iso = (day: string, hour = 12) => at(day, hour).toISOString();
const ms = (day: string, hour = 12) => at(day, hour).getTime();

/** A shopping trip that brings home the items named. */
const trip = (
  account: string,
  day: string,
  items: Array<[id: string, name: string, cat: string]> = [["bananas", "Bananas", "produce"]],
) =>
  append(
    account,
    items.map(([item, name, cat]) => ({
      op: "add" as const,
      item,
      qty: 1,
      unit: "ct",
      fields: { name, cat: cat as never },
      why: "bought",
      src: `receipt:shop-${day}`,
      ts: iso(day),
    })),
  );
const useUp = (account: string, id: string, day: string) =>
  append(account, [{ op: "use" as const, item: id, qty: null, why: "used up", ts: iso(day) }]);
const listed = (account: string, day: string, hour = 12) =>
  shopping(account, ms(day, hour)).lines.map((l) => l.name);
const heldOf = (account: string, day: string, hour = 12) => shopping(account, ms(day, hour)).held;

/* ── the rule itself ─────────────────────────────────────────────────────── */

section("when a written line has lapsed");
const fresh = { today: "2026-03-11", days: 1, passed: 0 };
check("the kitchen's own line stands while it is new", lapsed({ by: KITCHEN }, fresh) === null);
check(
  "a person's line never lapses, however old",
  lapsed({ by: "Sam" }, { today: "2026-09-01", days: 170, passed: 40 }) === null,
);
check(
  "nor a line off the shared note",
  lapsed({ by: HOUSEHOLD }, { today: "2026-09-01", days: 170, passed: 40 }) === null,
);
check(
  "nor a line from before authors were kept",
  lapsed({ by: null }, { today: "2026-09-01", days: 170, passed: 40 }) === null &&
    lapsed({}, { today: "2026-09-01", days: 170, passed: 40 }) === null,
);
check("three trips is the number", PASSED_OVER_TRIPS === 3);

/* ── the kitchen's own lines ─────────────────────────────────────────────── */

section("the kitchen's own lines leave on their own");
trip("ll", "2026-01-03");
trip("ll", "2026-01-10");
addToList("ll", [
  { name: "Panko breadcrumbs", by: KITCHEN, why: "for chicken parm", added: iso("2026-03-10", 9) },
  { name: "Yum yum sauce", by: "Sam", why: "Sam asked", added: iso("2026-03-10", 9) },
  { name: "Linguine", added: iso("2026-03-10", 9) },
  { name: "Baked beans", by: HOUSEHOLD, added: iso("2026-03-10", 9) },
]);
check("a line it wrote is on the list", listed("ll", "2026-03-11").includes("Panko breadcrumbs"));
const panko = shopping("ll", ms("2026-03-11")).lines.find((l) => l.name === "Panko breadcrumbs");
check(
  "with who wrote it and how long ago",
  panko?.by === KITCHEN && panko.days === 1 && panko.passed === 0,
);

trip("ll", "2026-03-12");
trip("ll", "2026-03-14");
check(
  "two trips that passed it by leave it standing",
  listed("ll", "2026-03-15").includes("Panko breadcrumbs") &&
    shopping("ll", ms("2026-03-15")).lines.find((l) => l.name === "Panko breadcrumbs")?.passed ===
      2,
);
const staleAtTwo = shopping("ll", ms("2026-03-15")).stale.length;
trip("ll", "2026-03-16");
check("the third takes it off", !listed("ll", "2026-03-17").includes("Panko breadcrumbs"));
const why = heldOf("ll", "2026-03-17").find((h) => h.name === "Panko breadcrumbs");
check(
  "and it is kept off with the reason, not silently",
  why?.kind === "lapsed" && /3 shopping trips have passed it by/.test(why.why),
);
check(
  "the file still holds the line",
  readList("ll").entries.some((e) => e.key === "panko-breadcrumbs"),
);

check(
  "lines people asked for are all still there",
  ["Yum yum sauce", "Linguine", "Baked beans"].every((n) => listed("ll", "2026-03-17").includes(n)),
);
const stale = shopping("ll", ms("2026-03-17")).stale.map((l) => l.name);
check(
  "and are named as the ones to ask about",
  ["Yum yum sauce", "Linguine", "Baked beans"].every((n) => stale.includes(n)) &&
    !stale.includes("Panko breadcrumbs"),
);
check("nothing is asked about before three trips", staleAtTwo === 0);

section("a line for one night's dinner");
addToList("ll", [
  {
    name: "Fresh basil",
    by: KITCHEN,
    why: "for caprese chicken",
    night: "2026-03-18",
    added: iso("2026-03-17", 9),
  },
]);
check("it is on the list that night", listed("ll", "2026-03-18", 20).includes("Fresh basil"));
check("and gone the morning after", !listed("ll", "2026-03-19", 8).includes("Fresh basil"));
check(
  "kept off as a dinner that has passed",
  /dinner on 2026-03-18, which has passed/.test(
    heldOf("ll", "2026-03-19", 8).find((h) => h.name === "Fresh basil")?.why ?? "",
  ),
);

section("asking again");
const again = addToList("ll", [
  { name: "Panko breadcrumbs", by: KITCHEN, why: "for chicken parm", added: iso("2026-03-17", 10) },
]);
check("a lapsed line asked for again is renewed, not doubled", again.merged.length === 1);
check("and is on the list again", listed("ll", "2026-03-17", 12).includes("Panko breadcrumbs"));
check(
  "with its reason written once",
  readList("ll").entries.find((e) => e.key === "panko-breadcrumbs")?.why === "for chicken parm",
);
addToList("ll", [{ name: "Fresh basil", by: "Sam", added: iso("2026-03-19", 9) }]);
const basil = readList("ll").entries.find((e) => e.key === "fresh-basil");
check(
  "a person asking for the kitchen's line makes it theirs, for any night",
  basil?.by === "Sam" && !basil.night && listed("ll", "2026-03-25").includes("Fresh basil"),
);

section("three weeks with no shop on record");
addToList("old", [{ name: "Fish sauce", by: KITCHEN, added: iso("2026-02-01", 9) }]);
check("on the list at three weeks", listed("old", "2026-02-22").includes("Fish sauce"));
check("off it the day after", !listed("old", "2026-02-23").includes("Fish sauce"));
check(
  "with the age as the reason",
  /22 days ago and it was never bought/.test(heldOf("old", "2026-02-23")[0]?.why ?? ""),
);

/* ── staples ─────────────────────────────────────────────────────────────── */

section("a staple shopping trips have passed by");
const both: Array<[string, string, string]> = [
  ["milk", "Milk", "dairy"],
  ["eggs", "Eggs", "dairy"],
];
trip("st", "2026-01-03", both);
trip("st", "2026-01-10", both);
useUp("st", "milk", "2026-03-11");
useUp("st", "eggs", "2026-03-11");
setDisposition("st", ["eggs"], "always");
check(
  "a staple that ran out is listed",
  listed("st", "2026-03-11", 13).includes("Milk") &&
    listed("st", "2026-03-11", 13).includes("Eggs"),
);
trip("st", "2026-03-12");
trip("st", "2026-03-14");
check("two trips without it change nothing", listed("st", "2026-03-15").includes("Milk"));
trip("st", "2026-03-16");
check("after the third it is no longer on the list", !listed("st", "2026-03-17").includes("Milk"));
const asked = shopping("st", ms("2026-03-17")).suggestions.find((s) => s.name === "Milk");
check(
  "it goes back to being a question, with the reason",
  !!asked && /3 shopping trips have passed it by/.test(asked.why),
);
check("a standing always outlasts the trips", listed("st", "2026-03-17").includes("Eggs"));
const later = heldOf("st", "2026-04-15").find((h) => h.name === "Milk");
check(
  "weeks on it is neither listed nor asked, and the reason says so",
  !shopping("st", ms("2026-04-15")).suggestions.some((s) => s.name === "Milk") &&
    later?.kind === "old" &&
    /out for 35 days, and 3 shopping trips have passed it by/.test(later.why),
);
trip("st", "2026-04-16", [["milk", "Milk", "dairy"]]);
useUp("st", "milk", "2026-04-17");
check(
  "bought and run out again, it is a staple again",
  listed("st", "2026-04-18").includes("Milk"),
);

/* ── receipts ────────────────────────────────────────────────────────────── */

section("a receipt and a line in a shopper's words");
addToList("rc", [
  { name: "Trash bags", by: "Sam" },
  { name: "Rice", by: "Sam" },
  { name: "Shredded pepper jack", by: "Sam" },
  { name: "Limes", by: "Sam" },
]);
trip("rc", "2026-03-12", [
  ["brandco-drawstring-trash-bags", "Brandco drawstring trash bags (90 ct)", "other"],
  ["shrimp-fried-rice", "Shrimp fried rice", "frozen"],
  ["shredded-pepper-jack-8-oz", "Shredded pepper jack (8 oz)", "dairy"],
]);
const home = fold("rc");
check("a product is the thing its name ends with", cameHome("Trash bags", home));
check("the same name once the pack size is set aside", cameHome("Shredded pepper jack", home));
check("one word is never matched by an ending", !cameHome("Rice", home));
check("and a thing that did not come home is not", !cameHome("Limes", home));
const settled = settleAfterPurchase("rc", [
  "brandco-drawstring-trash-bags",
  "shrimp-fried-rice",
  "shredded-pepper-jack-8-oz",
]);
check(
  "the receipt takes off what it brought home",
  settled.cleared.includes("Trash bags") && settled.cleared.includes("Shredded pepper jack"),
);
check(
  "and leaves what it did not",
  readList("rc")
    .entries.map((e) => e.name)
    .sort()
    .join(",") === "Limes,Rice",
);
check("a bought line needs no memory of being taken off", readList("rc").removed.length === 0);

/* ── taking a line off ───────────────────────────────────────────────────── */

section("finding the written line somebody names");
check(
  "by its name, whatever the case",
  (writtenTarget("rc", "limes") as { entry?: { key: string } }).entry?.key === "limes",
);
addToList("rc", [{ name: "Flour tortillas (10 ct)", by: "Sam" }]);
check(
  "by its name without the pack size",
  (writtenTarget("rc", "flour tortillas") as { entry?: { key: string } }).entry?.key ===
    "flour-tortillas-10-ct",
);
check("a name that is no line is refused", !writtenTarget("rc", "caviar").ok);

section("a line somebody took off is remembered");
check(
  "taking it off with their words",
  removeFromList("rc", ["limes"], { by: "Sam", why: "we have plenty", at: iso("2026-03-13") }) ===
    1,
);
check(
  "leaves a record of who and why",
  readList("rc").removed.at(-1)?.name === "Limes" &&
    readList("rc").removed.at(-1)?.why === "we have plenty",
);
const back = addToList("rc", [{ name: "Limes", by: KITCHEN }]);
check(
  "writing it back hands that record to whoever wrote it",
  back.added.length === 1 && back.back[0]?.by === "Sam" && back.back[0]?.why === "we have plenty",
);

/* ── the tool ────────────────────────────────────────────────────────────── */

section("the tool the model calls");
const tools = shoppingTools({
  sessionKey: A,
  chatGuids: [],
  config: { kitchen: { enabled: true, dir: BASE } },
} as never);
const tool = tools.find((t) => t.name === "kitchen_shopping")!;
const call = async (args: Record<string, unknown>) => {
  const res = (await tool.handler(args as never)) as {
    content: Array<{ text: string }>;
    isError?: boolean;
  };
  return { text: res.content[0]!.text, isError: Boolean(res.isError) };
};
const parses = (args: unknown) =>
  (tool.inputSchema as { safeParse: (x: unknown) => { success: boolean } }).safeParse(args).success;
check("a line with no author is not accepted", !parses({ add: [{ name: "Capers" }] }));
check("a line with one is", parses({ add: [{ name: "Capers", by: KITCHEN }] }));
check(
  "a removal needs its reason",
  !parses({ remove: [{ line: "Capers" }] }) && parses({ remove: [{ line: "Capers", why: "x" }] }),
);

trip("tl", "2026-01-03", [
  ["milk", "Milk", "dairy"],
  ["olive-oil", "Olive oil", "pantry"],
  ["shredded-pepper-jack-8-oz", "Shredded pepper jack (8 oz)", "dairy"],
]);
trip("tl", "2026-01-10", [["milk", "Milk", "dairy"]]);
useUp("tl", "milk", "2026-01-12");
useUp("tl", "shredded-pepper-jack-8-oz", "2026-01-12");

const theirs = await call({ add: [{ name: "Linguine", by: "Sam", why: "Sam asked" }] });
check(
  "a person's line is added with no talk of it leaving",
  !theirs.isError &&
    /On the list: Linguine/.test(theirs.text) &&
    !/Your own line/.test(theirs.text),
);
check(
  "and shown as theirs",
  /Linguine — Sam asked \[asked for by Sam, 0d on the list\]/.test(theirs.text),
);
const own = await call({ add: [{ name: "Capers", by: KITCHEN, night: "2099-01-01" }] });
check(
  "the kitchen's own line is told how it leaves",
  /Your own line \(Capers\) leaves by itself: after the dinner night, after 3 shops that pass it by, or three weeks\./.test(
    own.text,
  ),
);
check(
  "and shown as its own",
  /Capers — you added this \[your own line, 0d on the list\]/.test(own.text),
);
const bad = await call({ add: [{ name: "Dill", by: KITCHEN, night: "Thursday" }] });
check(
  "a night that is not a date writes nothing",
  bad.isError && !readList("tl").entries.some((e) => e.name === "Dill"),
);
const linked = await call({ add: [{ name: "Shredded pepper jack", by: "Sam" }] });
check(
  "a line in a shopper's words is tied to the item the house knows it as",
  !linked.isError &&
    readList("tl").entries.find((e) => e.name === "Shredded pepper jack")?.item ===
      "shredded-pepper-jack-8-oz",
);
const have = await call({ add: [{ name: "Olive oil", by: "Sam" }] });
check(
  "adding what the ledger says is in the house is said out loud",
  /The ledger says the house has Olive oil/.test(have.text),
);

const off = await call({ remove: [{ line: "linguine", why: "we have plenty", by: "Sam" }] });
check(
  "a written line is taken off by name",
  !off.isError &&
    /Taken off: Linguine\./.test(off.text) &&
    !readList("tl").entries.some((e) => e.name === "Linguine"),
);
const rewrote = await call({ add: [{ name: "Linguine", by: KITCHEN }] });
check(
  "writing it back says who took it off and why",
  /Linguine was taken off this list on \d{4}-\d\d-\d\d by Sam: "we have plenty"/.test(rewrote.text),
);
const derived = await call({ remove: [{ line: "Milk", why: "not wanted" }] });
check(
  "a run-out nobody wrote is not removed this way, and the reply says what to do",
  derived.isError && /Nobody wrote "Milk"/.test(derived.text) && /answer/.test(derived.text),
);
const before = readList("tl").entries.length;
const mixed = await call({
  remove: [
    { line: "Capers", why: "x" },
    { line: "Caviar", why: "x" },
  ],
});
check(
  "one unknown line in a removal changes nothing",
  mixed.isError && readList("tl").entries.length === before,
);

section("what the reply says about things kept off");
const many = Array.from({ length: 11 }, (_, i) => ({
  name: `Old thing ${i + 1}`,
  why: "ran out a while ago",
  kind: "old" as const,
}));
const said = heldText([
  {
    name: "Panko",
    why: "the kitchen added it and 3 shopping trips have passed it by",
    kind: "lapsed",
  },
  { name: "Soda", why: "not this trip", kind: "skip" },
  ...many,
]);
check("the count comes first", /^Kept off deliberately \(13\):/.test(said));
check(
  "a lapsed line is named with its reason",
  /Your own lines that lapsed: Panko \(the kitchen added it and 3 shopping trips/.test(said),
);
check(
  "a long group is counted and sampled, not listed whole",
  /\(11\): Old thing 1, .*Old thing 8, and 3 more/.test(said) && !/Old thing 9/.test(said),
);
check("nothing kept off prints nothing", heldText([]) === "");

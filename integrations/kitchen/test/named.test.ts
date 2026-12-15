/**
 * Which item in the house a recipe's ingredient names.
 *
 * What these hold:
 *
 *   - an ingredient written as the item's name, or as its name without the
 *     pack size, means that item;
 *   - a word that merely appears inside another item's name does not;
 *   - every reader of a recipe gets needs that carry the house's ids, so the
 *     house check and what a cooked dinner takes off the shelves agree;
 *   - saving a recipe says what was matched and what the ledger has never held.
 *
 * Runs against a scratch KITCHEN_DIR.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-named-"));
process.env.KITCHEN_DIR = BASE;
mkdirSync(join(BASE, "tenants", "t", "cookbook"), { recursive: true });
const A = "imessage:dm:+15550100001";
writeFileSync(
  join(BASE, "tenants.json"),
  JSON.stringify({
    version: 1,
    tenants: {
      t: {
        name: "test",
        created: "2026-01-01T00:00:00+00:00",
        members: [A],
        people: { [A]: "Alex" },
        dinners: [],
      },
    },
  }),
);

const { append, fold, live } = await import("../src/store.ts");
const { coreName, itemsNamed, linkNeeds, needId } = await import("../src/named.ts");
const { getRecipe, loadCookbook } = await import("../src/cookbook.ts");
const { cookable } = await import("../src/recipes.ts");
const { recordDinner } = await import("../src/dinner.ts");
const { kitchenTools } = await import("../tools.ts");

import { check, section } from "./harness.ts";

const add = (
  item: string,
  name: string,
  where: { cat: "pantry" | "seafood"; loc: "pantry" | "freezer" } = {
    cat: "pantry",
    loc: "pantry",
  },
) => ({
  op: "add" as const,
  item,
  qty: 1,
  unit: "ct",
  fields: { name, ...where },
});
append("t", [
  add("brandco-grated-parmesan-7-oz", "Brandco grated parmesan (7 oz)"),
  add("noodleco-teriyaki-udon", "Noodleco teriyaki stir-fry udon"),
  add("tilapia-fillets", "Tilapia fillets", { cat: "seafood", loc: "freezer" }),
  add("wide-egg-noodles", "Wide egg noodles"),
  add("peanut-butter", "Peanut butter"),
  add("rice-vinegar", "Rice vinegar"),
  add("old-sour-cream", "Sour cream"),
  add("farm-sour-cream-16-oz", "Farm sour cream (16 oz)"),
  add("veg-mix", "Farmco mixed vegetables (frozen, 5 lb)"),
]);
append("t", [add("dairyco-milk", "Whole milk"), add("farm-milk", "Whole milk")]);
append("t", [
  { op: "use", item: "old-sour-cream", qty: 1, fields: {}, why: "finished" },
  { op: "use", item: "dairyco-milk", qty: 1, fields: {}, why: "finished" },
]);
const items = fold("t");

/* ── naming ──────────────────────────────────────────────────────────────── */

section("what an ingredient names");

check(
  "a name without its pack size is its core",
  coreName("Brandco grated parmesan (7 oz)") === "brandco-grated-parmesan" &&
    coreName("Storeco mixed vegetables 5 lb bag") === "storeco-mixed-vegetables",
);
check("an id names its item", needId("tilapia-fillets", items) === "tilapia-fillets");
check("so does the item's name as written", needId("Tilapia fillets", items) === "tilapia-fillets");
check(
  "and a slug of the name when the id is shorter",
  needId("noodleco-teriyaki-stir-fry-udon", items) === "noodleco-teriyaki-udon",
);
check(
  "and a slug of the whole name, pack size and all",
  needId("farmco-mixed-vegetables-frozen-5-lb", items) === "veg-mix",
);
check(
  "and the name with the pack size left off",
  needId("brandco-grated-parmesan", items) === "brandco-grated-parmesan-7-oz",
);
check(
  "a word inside another item's name names nothing",
  itemsNamed("eggs", items).length === 0 &&
    itemsNamed("butter", items).length === 0 &&
    itemsNamed("rice", items).length === 0 &&
    itemsNamed("parmesan", items).length === 0,
);
check("and keeps its own slug", needId("Sirloin steak", items) === "sirloin-steak");
check(
  "a name finds the item it is, run out or not, before one that only contains it",
  itemsNamed("sour-cream", items).length === 1 &&
    needId("sour-cream", items) === "old-sour-cream" &&
    needId("farm-sour-cream", items) === "farm-sour-cream-16-oz",
);
check(
  "of two items with one name, the one still in the house",
  fold("t")["dairyco-milk"]?.gone === true &&
    itemsNamed("whole-milk", items).length === 2 &&
    needId("whole-milk", items) === "farm-milk",
);

const l = linkNeeds(
  [
    ["Tilapia fillets", 1],
    ["brandco-grated-parmesan", 0.25],
    ["Brandco grated parmesan (7 oz)", 0.25],
    ["sirloin-steak", 1],
    ["salt", null],
  ],
  items,
);
check(
  "needs carry the house's ids, and two that name one item become one line",
  JSON.stringify(l.needs) ===
    JSON.stringify([
      ["tilapia-fillets", 1],
      ["brandco-grated-parmesan-7-oz", 0.5],
      ["sirloin-steak", 1],
      ["salt", null],
    ]),
);
check(
  "what was matched is reported, with the item's name",
  l.moved.length === 3 && l.moved[1]?.name === "Brandco grated parmesan (7 oz)",
);
check("and what the ledger has never held", l.unknown.join() === "sirloin-steak,salt");

/* ── every reader ────────────────────────────────────────────────────────── */

section("a recipe as it is read");

// Written the way eleven real recipes were: display names where ids belong.
writeFileSync(
  join(BASE, "tenants", "t", "cookbook", "parmesan-tilapia.json"),
  JSON.stringify({
    id: "parmesan-tilapia",
    base: null,
    name: "Parmesan tilapia",
    desc: "",
    minutes: 25,
    serves: 2,
    needs: [
      ["Tilapia fillets", 1],
      ["brandco-grated-parmesan", 0.25],
    ],
    ingredients: [],
    steps: [],
    cat: "dinner",
    built: "2026-01-01T00:00:00+00:00",
  }),
);
const oddAt = (name: string) => join(BASE, "tenants", "t", "cookbook", `${name}.json`);
writeFileSync(oddAt("odd"), JSON.stringify({ id: "odd", name: "Odd", needs: "not a list" }));
writeFileSync(
  oddAt("odder"),
  JSON.stringify({ id: "odder", name: "Odder", needs: [null, ["Tilapia fillets", 1]] }),
);

const read = getRecipe("t", "parmesan-tilapia");
check(
  "one recipe is read with the house's ids",
  JSON.stringify(read?.needs) ===
    JSON.stringify([
      ["tilapia-fillets", 1],
      ["brandco-grated-parmesan-7-oz", 0.25],
    ]),
);
const book = loadCookbook("t");
check(
  "so is the whole cookbook",
  book.find((r) => r.id === "parmesan-tilapia")?.needs[0]?.[0] === "tilapia-fillets",
);
check(
  "a recipe whose needs are not a list is kept as it is",
  (book.find((r) => r.id === "odd")?.needs as unknown) === "not a list",
);
check(
  "and so is one with an entry that cannot be read: it costs that recipe's links, not the cookbook",
  JSON.stringify(book.find((r) => r.id === "odder")?.needs) ===
    JSON.stringify([null, ["Tilapia fillets", 1]]),
);
check(
  "the file on disk is not rewritten by a read",
  readFileSync(join(BASE, "tenants", "t", "cookbook", "parmesan-tilapia.json"), "utf8").includes(
    '"Tilapia fillets"',
  ),
);
const ready = cookable(
  items,
  book.filter((r) => r.id === "parmesan-tilapia").map((r) => ({ ...r, desc: r.desc ?? "" })),
);
check("the dish counts as cookable from the house", ready[0]?.ready === true);

/* ── the dinner tool ─────────────────────────────────────────────────────── */

section("through the dinner tool");

const dish = {
  name: "Parmesan tilapia",
  recipe: "parmesan-tilapia",
  protein: "fish" as const,
  format: "skillet or stir-fry" as const,
};
const at = (hhmm: string) => new Date(`2026-01-13T${hhmm}:00`);
const sug = recordDinner(
  "t",
  { action: "suggest", night: "2026-01-13", dish, by: "edmund" },
  at("09:00"),
);
check("nothing in the house is said to be lacking", !/ledger lacks/.test(sug.text));
recordDinner(
  "t",
  { action: "agreed", night: "2026-01-13", dish, by: A, because: { who: A, said: "yes please" } },
  at("10:00"),
);
const before = live("t").find((i) => i.id === "tilapia-fillets")?.qty;
recordDinner("t", { action: "cooked", night: "2026-01-13", by: A }, at("19:00"));
const after = fold("t")["tilapia-fillets"];
check(
  "cooking it takes the fish off the shelves under its own id",
  before === 1 && (after?.qty === 0 || after?.gone === true),
);
check("and makes no item out of the display name", !("Tilapia fillets" in fold("t")));

/* ── saving ──────────────────────────────────────────────────────────────── */

section("saving a recipe");

const save = kitchenTools({
  sessionKey: A,
  chatGuids: [],
  config: { kitchen: { enabled: true, dir: BASE }, paths: { data_dir: BASE } },
} as never).find((t) => t.name === "kitchen_recipe_save");
const res = await save?.handler({
  account: "t",
  name: "Udon with parmesan",
  desc: "A test dish.",
  minutes: 20,
  serves: 2,
  cat: "dinner",
  needs: [
    ["noodleco-teriyaki-stir-fry-udon", 1],
    ["brandco-grated-parmesan", 0.1],
    ["sirloin-steak", 1],
    ["salt", null],
  ],
  ingredients: [{ name: "Udon", amount: "1 pack" }],
  steps: [
    {
      n: 1,
      title: "Cook",
      body: "Cook the udon.",
      uses: [{ ingredient: "Udon", amount: "1 pack" }],
      parts: ["Boil the udon for 3 minutes."],
    },
    { n: 2, title: "Rest", body: "Let it sit.", uses: [], parts: ["Rest 2 minutes."] },
    { n: 3, title: "Serve", body: "Plate it.", parts: ["Divide between two bowls."] },
  ],
} as never);
const said = (res as { content: Array<{ text: string }> }).content[0]?.text ?? "";
check(
  "a step said to add nothing is not called unfinished",
  !/NOT FINISHED: steps? [^\n]*\b2\b[^\n]* no ingredients of their own/.test(said),
);
check(
  "a step that did not say is",
  /NOT FINISHED: step 3 came back with no ingredients of their own/.test(said),
);
check(
  "the answer says which ingredients it matched to the house",
  /Matched to the house by name/.test(said) &&
    said.includes(
      "noodleco-teriyaki-stir-fry-udon is Noodleco teriyaki stir-fry udon (noodleco-teriyaki-udon)",
    ),
);
check(
  "and which the ledger has never held, leaving pantry basics out",
  /never held: sirloin-steak\./.test(said) && !/never held:.*salt/.test(said),
);
check(
  "the file is written with the house's ids",
  JSON.stringify(
    JSON.parse(
      readFileSync(join(BASE, "tenants", "t", "cookbook", "udon-with-parmesan.json"), "utf8"),
    ).needs,
  ) ===
    JSON.stringify([
      ["noodleco-teriyaki-udon", 1],
      ["brandco-grated-parmesan-7-oz", 0.1],
      ["sirloin-steak", 1],
      ["salt", null],
    ]),
);

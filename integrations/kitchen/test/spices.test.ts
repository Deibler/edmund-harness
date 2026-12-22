/**
 * Which jars the dinners used, and which sat there.
 *
 *   - fresh garlic is not garlic powder, and paprika is not the smoked kind;
 *   - what the recipe page lists is counted, not what the log filed it under;
 *   - a jar nearly empty is never put forward as one to use up;
 *   - a house with little on record is told nothing.
 *
 * Runs against a scratch KITCHEN_DIR.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-spices-"));
process.env.KITCHEN_DIR = BASE;
const A = "imessage:dm:+15550100001";
const house = { name: "test", created: "2026-01-01T00:00:00+00:00", members: [A] };
writeFileSync(
  join(BASE, "tenants.json"),
  JSON.stringify({ version: 1, tenants: { t: house, quiet: house } }),
);
for (const t of ["t", "quiet"]) {
  mkdirSync(join(BASE, "tenants", t, "cookbook"), { recursive: true });
}

const { append } = await import("../src/store.ts");
const { getAccount } = await import("../src/accounts.ts");
const { jarNamed, spiceLines, spiceUse } = await import("../src/spices.ts");
const { tonightBrief } = await import("../src/brief.ts");

import { check, section } from "./harness.ts";

const NOW = new Date("2026-03-01T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

const jar = (
  item: string,
  name: string,
  level: "full" | "low" = "full",
  aliases: string[] = [],
) => ({
  op: "add" as const,
  item,
  ts: ago(90),
  fields: { name, cat: "spice" as const, loc: "spice rack" as const, level, aliases },
});
const RACK = [
  jar("salt", "Salt"),
  jar("black-pepper", "Black pepper"),
  jar("garlic-powder", "Garlic powder"),
  jar("paprika", "Paprika"),
  jar("smoked-paprika", "Smoked paprika"),
  jar("parsley-dried", "Parsley, dried"),
  jar("cumin", "Cumin", "low"),
  jar("ranch-hand-cajun-rub", "Ranch Hand Cajun rub"),
  jar("steak-seasoning", "Brandco Montreal steak seasoning"),
  jar("chipotle", "Ground chipotle chili pepper", "full", ["chipotle powder"]),
];

section("which jar an ingredient names");
const jars = RACK.map((r) => ({ id: r.item, name: r.fields.name, aliases: r.fields.aliases }));
const named = (s: string) => jarNamed(s, jars)?.id ?? null;
check("the same words in another order", named("Dried parsley") === "parsley-dried");
check("a shorter way of saying a longer name", named("Cajun rub") === "ranch-hand-cajun-rub");
check("an alias", named("Chipotle powder") === "chipotle");
check("fresh garlic is not the powder", named("Garlic") === null);
check("paprika is not the smoked kind", named("Paprika") === "paprika");
check("a bell pepper is no jar", named("Red bell pepper") === null);

section("counting what was cooked");
const page = (id: string, name: string, ingredients: string[]) =>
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
      ingredients: ingredients.map((n) => ({ name: n, amount: "1 tsp" })),
      steps: [],
      cat: "dinner",
      built: "2026-01-01T00:00:00+00:00",
    }),
  );
page("weeknight-chicken", "Weeknight chicken", ["Chicken", "Garlic", "Smoked paprika", "Salt"]);
page("cajun-pasta", "Cajun pasta", ["Pasta", "Cajun rub", "Smoked paprika"]);
const cooked = (why: string, days: number, item: string) =>
  append("t", [{ op: "use", item, some: true, src: "cooked", why, ts: ago(days) }]);
append("t", RACK);
// The log files the fresh garlic under the powder; the page knows better.
for (const d of [3, 10, 17, 24]) cooked("Weeknight chicken", d, "garlic-powder");
cooked("Cajun pasta", 5, "salt");
cooked("Something with no page", 7, "parsley-dried");
cooked("Another with no page and no jar", 8, "salt");
cooked("Weeknight chicken", 80, "paprika");

const u = spiceUse("t", NOW);
const n = (name: string) => u.used.find((s) => s.name === name)?.n ?? 0;
check("a spice on the page counts each time it was cooked", n("Smoked paprika") === 5);
check("the page is believed over the log", n("Garlic powder") === 0);
check("a dish with no page counts what was logged", n("Parsley, dried") === 1);
check("a dish nobody can say was seasoned is left out", u.dishes === 6);
check("a jar never used is idle", u.idle.includes("Brandco Montreal steak seasoning"));
check("one last used before the window is idle", u.idle.includes("Paprika"));
check(
  "salt and black pepper are not spoken of",
  !/^(salt|black pepper)$/im.test(u.idle.join("\n")),
);
check("a jar nearly empty is not one to use up", !u.idle.includes("Cumin"));
check("and is named as nearly empty", u.low.includes("Cumin"));

section("in the brief");
const text = tonightBrief("t", getAccount("t")!, { now: NOW }).text;
check("the brief names the jars that sit", /none of those used: .*Montreal steak/.test(text));
check(
  "and the one leaned on",
  /leaned on most over 6 cooked dishes.*Smoked paprika \(5\)/.test(text),
);
append("quiet", RACK);
check("a house with nothing cooked is told nothing", !spiceLines(spiceUse("quiet", NOW)).length);

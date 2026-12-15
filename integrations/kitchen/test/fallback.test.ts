/**
 * The fallback dinner text reads the nights on record.
 *
 * The text that goes when nobody planned the night is picked by a formula
 * with no model in it. It knew only its own picks of the last week, so on the
 * one night in a while that it fired it could text the dinner the household
 * had two nights ago, or the one somebody turned down yesterday. These hold:
 *
 *   - a recipe anybody put forward or cooked in the last two weeks ranks
 *     below one nobody has (`steerFrom`, `steerFor`);
 *   - a recipe somebody turned down in that time is never picked;
 *   - a lunch text is not steered by dinners;
 *   - a journal that cannot be read costs the pick what the journal knew and
 *     does not stop the text.
 *
 * Runs against a scratch KITCHEN_DIR with its own catalog. Nothing here sends.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, section } from "./harness.ts";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-fallback-"));
process.env.KITCHEN_DIR = BASE;
process.env.KITCHEN_RECIPES = join(BASE, "catalog.json");
const A = "imessage:dm:+15550100021";
const dinner = (id: string, name: string, needs: string[]) => ({
  id,
  name,
  desc: "",
  minutes: 30,
  cat: "dinner",
  needs: needs.map((n) => [n, 1]),
});
writeFileSync(
  process.env.KITCHEN_RECIPES,
  JSON.stringify({
    recipes: [
      dinner("rice-bowls", "Shrimp rice bowls", ["shrimp", "rice"]),
      dinner("egg-rice", "Chicken and egg over rice", ["chicken", "rice"]),
      dinner("sausage-gravy", "Biscuits and sausage gravy", ["sausage", "biscuits"]),
      // Not in the house: one thing short, so it ranks below every ready dinner.
      dinner("pork-roast", "Roast pork with onions", ["pork", "rice"]),
    ],
  }),
);
for (const id of ["fb", "broken"]) mkdirSync(join(BASE, "tenants", id), { recursive: true });
writeFileSync(
  join(BASE, "tenants.json"),
  JSON.stringify({
    version: 1,
    tenants: Object.fromEntries(
      ["fb", "broken"].map((id) => [
        id,
        { name: id, created: "2026-01-01T00:00:00+00:00", members: [A], people: { [A]: "Alex" } },
      ]),
    ),
  }),
);
// A journal that cannot be read: a folder where the file should be.
mkdirSync(join(BASE, "tenants", "broken", "journal.jsonl"));

const { getAccount } = await import("../src/accounts.ts");
const { evenings } = await import("../src/evenings.ts");
const { journal } = await import("../src/journal.ts");
const { pickFor, steerFor } = await import("../src/schedules.ts");
const { append } = await import("../src/store.ts");
const { STEER_DAYS, steerFrom } = await import("../src/variety.ts");

for (const account of ["fb", "broken"])
  append(
    account,
    ["shrimp", "rice", "chicken", "sausage", "biscuits"].map((item) => ({
      op: "add" as const,
      item,
      qty: 4,
      unit: "ct",
      fields: { name: item, cat: "pantry", loc: "pantry" },
      src: "receipt:shop-2026-04-01",
    })),
  );

const acct = getAccount("fb")!;
const NOW = new Date("2026-04-20T15:00:00");
const TODAY = "2026-04-20";
const at = (night: string, hhmm = "09:00") => new Date(`${night}T${hhmm}:00`).toISOString();
const picked = (recent: string[] = [], refused: string[] = []) =>
  pickFor("fb", acct, "dinner", NOW, new Set(recent), new Set(refused))?.recipe.id ?? null;

/* ── the pick itself ─────────────────────────────────────────────────────── */

section("what the pick does with what it is told");

const first = picked();
const ready = ["rice-bowls", "egg-rice", "sausage-gravy"];
check("with nothing on record it picks a dinner the house can make", ready.includes(first ?? ""));

const second = picked([first!]);
check(
  "a dinner put forward lately loses to one that was not",
  second !== first && ready.includes(second ?? ""),
);
const third = picked([first!, second!]);
check(
  "and so does the next, down to the last dinner the house can make",
  third !== first && third !== second && ready.includes(third ?? ""),
);
check(
  "when every ready dinner was put forward lately, one of them still goes: a repeat beats a shop",
  ready.includes(picked(ready) ?? ""),
);

check("a dinner somebody turned down is not picked", picked([], [first!]) !== first);
check(
  "not even when it is the only one the house can make",
  picked(
    [],
    ready.filter((r) => r !== "egg-rice"),
  ) === "egg-rice" && picked([], ready) === "pork-roast",
);
check(
  "with every dinner turned down there is no pick, and no error",
  picked([], [...ready, "pork-roast"]) === null,
);

/* ── what the nights on record say ───────────────────────────────────────── */

section("what the nights on record steer it away from");

const dish = (recipe: string, name = recipe) => ({ recipe, name });
// Twelve nights ago: put forward by the kitchen, nobody answered.
journal(
  "fb",
  [{ kind: "proposed", night: "2026-04-08", dish: dish("rice-bowls"), by: "edmund" }],
  at("2026-04-08"),
);
// Five nights ago: a member's own choice, cooked.
journal(
  "fb",
  [{ kind: "proposed", night: "2026-04-15", dish: dish("egg-rice"), by: A, agreed: true }],
  at("2026-04-15"),
);
journal(
  "fb",
  [{ kind: "outcome", night: "2026-04-15", what: "cooked", dish: dish("egg-rice"), who: A }],
  at("2026-04-15", "20:00"),
);
// Yesterday: put forward, and turned down in words with no proposal named.
journal(
  "fb",
  [{ kind: "proposed", night: "2026-04-19", dish: dish("sausage-gravy"), by: "edmund" }],
  at("2026-04-19"),
);
journal(
  "fb",
  [{ kind: "answer", night: "2026-04-19", who: A, said: "not tonight", verdict: "no" }],
  at("2026-04-19", "13:00"),
);
// Six nights ago nothing was put forward; they said afterwards what they had made.
journal(
  "fb",
  [{ kind: "outcome", night: "2026-04-14", what: "other", dish: dish("pork-roast"), who: A }],
  at("2026-04-14", "20:00"),
);
// A dinner with no page has no id to steer by.
journal(
  "fb",
  [{ kind: "proposed", night: "2026-04-17", dish: { name: "Leftover night soup" }, by: A }],
  at("2026-04-17"),
);

const nights = () => [...evenings("fb", { acct }).values()];
const steer = steerFrom(nights(), TODAY);
check(
  "what anybody put forward or cooked in the last two weeks is known",
  steer.had.has("rice-bowls") && steer.had.has("egg-rice") && steer.had.has("sausage-gravy"),
);
check("so is a dinner nobody put forward that they said they made", steer.had.has("pork-roast"));
check("a dinner with no page adds nothing", steer.had.size === 4);
check(
  "what stood when somebody said no is known as turned down, named or not",
  steer.refused.has("sausage-gravy") && steer.refused.size === 1,
);
check(
  "a yes is not a refusal",
  (() => {
    const j = [...nights()];
    const ev = j.find((e) => e.night === "2026-04-15")!;
    const yes = {
      ...ev,
      answers: [
        {
          id: "a1",
          ts: at("2026-04-15", "12:00"),
          kind: "answer" as const,
          night: ev.night,
          said: "yes please",
          verdict: "yes" as const,
        },
      ],
    };
    return !steerFrom([yes], TODAY).refused.has("egg-rice");
  })(),
);
check(
  "a change of mind refuses what stood before it",
  (() => {
    const ev = nights().find((e) => e.night === "2026-04-08")!;
    const changed = {
      ...ev,
      answers: [
        {
          id: "a2",
          ts: at("2026-04-08", "12:00"),
          kind: "answer" as const,
          night: ev.night,
          said: "tacos instead",
          verdict: "change" as const,
          proposal: ev.proposals[0]!.id,
        },
      ],
    };
    return steerFrom([changed], TODAY).refused.has("rice-bowls");
  })(),
);
check(
  "an answer that names the dinner it is about refuses that one, not a later one",
  (() => {
    const ev = nights().find((e) => e.night === "2026-04-08")!;
    const first = ev.proposals[0]!;
    const later = {
      ...first,
      id: "p-later",
      ts: at("2026-04-08", "11:00"),
      dish: dish("egg-rice"),
    };
    const refused = steerFrom(
      [
        {
          ...ev,
          proposals: [first, later],
          answers: [
            {
              id: "a3",
              ts: at("2026-04-08", "12:00"),
              kind: "answer" as const,
              night: ev.night,
              said: "not the rice bowls",
              verdict: "no" as const,
              proposal: first.id,
            },
          ],
        },
      ],
      TODAY,
    ).refused;
    return refused.has("rice-bowls") && !refused.has("egg-rice");
  })(),
);
check(
  `nothing older than ${STEER_DAYS} nights is held against a dinner`,
  !steerFrom(nights(), "2026-04-23").had.has("rice-bowls") &&
    steerFrom(nights(), "2026-04-22").had.has("rice-bowls"),
);
check(
  "a night after today is not read",
  !steerFrom(nights(), "2026-04-13").had.has("egg-rice") &&
    !steerFrom(nights(), "2026-04-13").had.has("pork-roast"),
);

/* ── the two together, as the schedule uses them ─────────────────────────── */

section("what a schedule's pick is steered by");

// A pick of its own that the nights on record know nothing about.
const own = { meal: "dinner" as const, picks: [{ day: "2026-04-18", recipe: "own-pick" }] };
const s = steerFor("fb", acct, own, NOW);
check(
  "its own picks of the last week and what the nights hold, together",
  s.recent.has("own-pick") && s.recent.has("rice-bowls") && s.recent.has("egg-rice"),
);
check("the dinner turned down yesterday is refused", s.refused.has("sausage-gravy"));
check(
  "an own pick older than a week is forgotten",
  !steerFor(
    "fb",
    acct,
    { meal: "dinner", picks: [{ day: "2026-04-01", recipe: "own-pick" }] },
    NOW,
  ).recent.has("own-pick"),
);
const lunch = steerFor("fb", acct, { meal: "lunch", picks: [] }, NOW);
check("a lunch text is not steered by dinners", !lunch.recent.size && !lunch.refused.size);

const chosen = pickFor("fb", acct, "dinner", NOW, s.recent, s.refused)?.recipe.id;
check(
  "the pick is not the dinner turned down yesterday, though the house can make it",
  chosen !== "sausage-gravy" && !!chosen,
);

const quiet = console.error;
let said = "";
console.error = (...a: unknown[]) => {
  said += a.join(" ");
};
const b = steerFor("broken", getAccount("broken")!, own, NOW);
console.error = quiet;
check(
  "a journal that cannot be read costs what it knew and nothing else",
  b.recent.has("own-pick") && b.recent.size === 1 && !b.refused.size,
);
check("and says so", /could not be read/.test(said));
check(
  "the text still has a dinner to name",
  !!pickFor("broken", getAccount("broken")!, "dinner", NOW, b.recent, b.refused),
);

// fire() texts real phones, so its use of the steer is pinned by source.
const fireSource = readFileSync(join(import.meta.dir, "..", "src", "schedules.ts"), "utf8");
check(
  "fire picks with the steer, both halves",
  /const steer = steerFor\(account, acct, d, now\);\s+const pick = pickFor\(account, acct, d\.meal, now, steer\.recent, steer\.refused\);/.test(
    fireSource,
  ),
);

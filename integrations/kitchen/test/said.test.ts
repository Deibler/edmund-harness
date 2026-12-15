/**
 * What the household has told the kitchen, and what it still has to ask.
 *
 * The failures worth a test:
 *
 *   - a statement that is recorded and sets nothing, or sets the wrong thing;
 *   - a setting changed with the rest of the household's preferences lost;
 *   - a goal relied on long after anybody said it;
 *   - a question asked for ever because its answer never closes it, or never
 *     asked because nothing noticed the answer was missing.
 *
 * Runs against a scratch KITCHEN_DIR.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = mkdtempSync(join(tmpdir(), "kitchen-said-"));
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
        diet: { avoid: ["pizza"], style: "high-protein" },
        prefs: { vibe: "cozy", mode: "prep", avoid_methods: ["crockpot", "instantpot"] },
        dinners: [
          {
            id: "d1",
            at: "15:00",
            days: [],
            to: [A],
            meal: "dinner",
            on: true,
            note: "Lean dinners while Alex is cutting.",
            created: "2026-01-01T00:00:00+00:00",
          },
        ],
      },
    },
  }),
);
const recipe = (id: string, name: string) =>
  writeFileSync(
    join(BASE, "tenants", "t", "cookbook", `${id}.json`),
    JSON.stringify({
      id,
      base: null,
      name,
      desc: "",
      minutes: 360,
      serves: 4,
      needs: [],
      ingredients: [],
      steps: [],
      cat: "dinner",
      built: "2026-01-01T00:00:00+00:00",
    }),
  );
recipe("crockpot-chili", "Crockpot chili");
recipe("slow-cooker-pulled-pork", "Slow cooker pulled pork");
recipe("lemon-cod", "Lemon cod");

const {
  GOAL_REVIEW_DAYS,
  markAsked,
  openQuestions,
  parseClock,
  parseMethod,
  say,
  statements,
  withdraw,
} = await import("../src/said.ts");
const { getAccount } = await import("../src/accounts.ts");
const { nightOf } = await import("../src/journal.ts");

import { check, section } from "./harness.ts";

const acct = () => getAccount("t")!;
const keys = (now?: Date) => openQuestions("t", acct(), now ? { now } : {}).map((q) => q.key);
const T0 = "2026-01-10T15:00:00+00:00";

/* ── reading what a person typed ─────────────────────────────────────────── */

section("times and methods as people say them");
check("6:45 pm", parseClock("6:45 pm") === "18:45");
check("645pm", parseClock("645pm") === "18:45");
check("a bare 7 about dinner is the evening", parseClock("7") === "19:00");
check("24-hour stays as written", parseClock("18:30") === "18:30");
check("midday is not midnight", parseClock("12pm") === "12:00");
check("a word is not a time", parseClock("after work") === null);
check("slow cooker is the crockpot", parseMethod("Slow cooker") === "crockpot");
check("so is crock pot", parseMethod("crock pot") === "crockpot");
check("a method nobody has is refused", parseMethod("sous vide") === null);

/* ── what is open before anybody has said anything ───────────────────────── */

section("what the kitchen has to ask");
check("the eat time, because they get a dinner text", keys().includes("eat_time"));
check("what they are aiming for", keys().includes("goal"));
check(
  "a ban nobody is on record behind, when it hides dinners",
  keys().includes("avoid_method:crockpot"),
);
check("but not one that hides none", !keys().includes("avoid_method:instantpot"));
check("the eat time comes first", keys()[0] === "eat_time");
const slowQ = openQuestions("t", acct()).find((q) => q.key === "avoid_method:crockpot")!;
check("the slow cooker question says what the ban costs", /hides 2 dinners/.test(slowQ.why));
check(
  "the goal question quotes the old steer it has to check",
  /Lean dinners while Alex is cutting/.test(
    openQuestions("t", acct()).find((q) => q.key === "goal")!.why,
  ),
);

markAsked("t", "eat_time", { who: A, session: A }, T0);
check(
  "a question put to somebody remembers it was",
  openQuestions("t", acct()).find((q) => q.key === "eat_time")!.asked.length === 1,
);

/* ── saying things ───────────────────────────────────────────────────────── */

section("a statement sets what it names");
const eat = say(
  "t",
  { topic: "eat_time", text: "we eat around 6:45", value: "6:45 pm", who: A },
  T0,
);
check("the eat time lands in the registry", acct().schedule?.dinner === "18:45");
check("the statement keeps their words", eat.entry.text === "we eat around 6:45");
check("and the question closes", !keys().includes("eat_time"));

let threw = false;
try {
  say("t", { topic: "eat_time", text: "whenever", who: A }, T0);
} catch {
  threw = true;
}
check("an eat time that is not a time is refused", threw);
check("and leaves the one on record alone", acct().schedule?.dinner === "18:45");

const lift = say(
  "t",
  {
    topic: "avoid_method",
    text: "slow cooker is fine if you tell us by noon",
    value: "slow cooker",
    lift: true,
    who: A,
  },
  T0,
);
check("lifting a ban takes it off the list", !acct().prefs?.avoid_methods?.includes("crockpot"));
check("and leaves the other ban", acct().prefs?.avoid_methods?.includes("instantpot") === true);
check(
  "and the rest of their preferences",
  acct().prefs?.vibe === "cozy" && acct().prefs?.mode === "prep",
);
check("and closes its question", !keys().includes("avoid_method:crockpot"));

withdraw("t", lift.entry.id, { who: A }, T0);
check(
  "taking the lift back bans it again",
  acct().prefs?.avoid_methods?.includes("crockpot") === true,
);
check("and the question is open again", keys().includes("avoid_method:crockpot"));

say(
  "t",
  { topic: "avoid_method", text: "keep the slow cooker off", value: "crockpot", who: A },
  T0,
);
check("a ban somebody restated is no longer a question", !keys().includes("avoid_method:crockpot"));

say("t", { topic: "avoid_food", text: "no mushrooms please", value: "mushrooms", who: A }, T0);
check("an avoided food joins the list", acct().diet?.avoid?.includes("mushrooms") === true);
check("beside what was there", acct().diet?.avoid?.includes("pizza") === true);
check("and how they eat is untouched", acct().diet?.style === "high-protein");

threw = false;
try {
  say("t", { topic: "avoid_method", text: "no sous vide", value: "sous vide", who: A }, T0);
} catch {
  threw = true;
}
check("a method the kitchen does not know is refused", threw);

/* ── goals lapse ─────────────────────────────────────────────────────────── */

section("a goal is relied on for a while, then asked about again");
const goal = say("t", { topic: "goal", text: "more protein, we started lifting", who: A }, T0);
const due = new Date(Date.parse(T0) + GOAL_REVIEW_DAYS * 86_400_000);
check("a goal with no end is due a check in six weeks", goal.entry.until === nightOf(due));
const before = new Date(Date.parse(T0) + 5 * 86_400_000);
const after = new Date(Date.parse(T0) + (GOAL_REVIEW_DAYS + 3) * 86_400_000);
check("while it stands the goal is not a question", !keys(before).includes("goal"));
check(
  "and it is among the standing statements",
  statements("t", { now: before }).some((s) => s.topic === "goal"),
);
check("once it is past its date it is a question again", keys(after).includes("goal"));
check("and no longer stands", !statements("t", { now: after }).some((s) => s.topic === "goal"));
check(
  "the reopened question quotes the goal that lapsed",
  /more protein, we started lifting/.test(
    openQuestions("t", acct(), { now: after }).find((q) => q.key === "goal")?.why ?? "",
  ),
);

say(
  "t",
  { topic: "eat_time", text: "make it 7 now", value: "7", who: A },
  "2026-01-12T15:00:00+00:00",
);
check("a newer eat time replaces the older", acct().schedule?.dinner === "19:00");
check(
  "and only one stands",
  statements("t", { now: before }).filter((s) => s.topic === "eat_time").length === 1,
);

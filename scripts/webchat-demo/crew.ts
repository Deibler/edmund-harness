/** Agents for the demo: some at work for as long as it runs, and a few months of finished ones. */
import type { ChatWorld } from "../../tests/helpers/chat-world.ts";
import { type Did, helperFiles, pastHelper } from "./helper.ts";
import { FERRY, SHINGLE_PRICES } from "./papers.ts";
import { HOTEL_TASK } from "./tasks.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const TEAM = "weekend";

const FORECAST: Did[] = [
  { say: "I'll take three forecasts and compare them hour by hour." },
  { use: "web_search", on: "Saturday hourly forecast" },
  { use: "web_fetch", on: "weather.example/hourly" },
  { use: "web_fetch", on: "sky.example/saturday" },
  { say: "Two agree so far: dry until about 4 pm. The third puts the first showers at 2." },
  { use: "get_weather", on: "wind above 15 mph" },
  { use: "read", on: "shed-roof.md" },
];
const PLAN: Did[] = [
  { use: "read", on: "shed-roof.md" },
  {
    say: "The order matters more than the hours: plywood while there are **two of you**, drip edge along the eaves next, then underlayment.",
  },
  { use: "write", on: "saturday-plan.md" },
  { use: "web_search", on: "how long to shingle 80 square feet" },
];
const STOCK: Did[] = [
  { use: "web_fetch", on: "store.example/ridgeline" },
  { use: "browser", on: "Stock at the closest store" },
  { say: "The closest store lists nine bundles. I'm checking that three share a lot number." },
  { use: "browser", on: "Lot numbers" },
];

/** Three on one errand and one on its own, for as long as the demo is open. */
export function atWork(world: ChatWorld): void {
  const go = (
    id: string,
    title: string,
    asked: string,
    work: Did[],
    of: { team?: string; task?: string } = {},
  ) => {
    const run = helperFiles(world, { id, title, ...of, asked, result: "", work });
    run.begin();
    const started = Date.now() - 4 * MIN;
    const past = Math.ceil(work.length / 2);
    for (const [i, d] of work.slice(0, past).entries()) run.do(d, started + i * 40_000);
    let next = past;
    setInterval(() => run.do(work[next++ % work.length]!), 3_500 + id.length * 200).unref();
  };
  go(
    "forecast",
    "Compare Saturday's forecasts",
    "Compare three hourly forecasts for Saturday and say when it is likely to stay dry. Note where they disagree.",
    FORECAST,
    { team: TEAM },
  );
  go("plan", "Plan the roof day", "Write a plan for Saturday, hour by hour.", PLAN, { team: TEAM });
  go("stock", "Check the shingles are in stock", "Three bundles from one lot.", STOCK, {
    team: TEAM,
  });
  go(
    "race",
    "Find a hotel near the race",
    "Quiet, within a mile of the start, March 13.",
    [
      { use: "web_search", on: "quiet hotels near the start" },
      { use: "web_fetch", on: "hotels.example/list" },
      { say: "Two are inside a mile. One has early breakfast on race day." },
    ],
    { task: HOTEL_TASK },
  );
}

const PAST: Array<[daysAgo: number, title: string, outcome: string]> = [
  [1, "Read back the race rules", "Headphones are allowed, but bibs must be on the front."],
  [2, "Price the roof plywood", "Four sheets come to $118 at the closest store."],
  [2, "Sketch the roof overhang", "Six inches on each side keeps the walls dry."],
  [4, "Find a guitar teacher", "Two teach evenings; one has a free first lesson."],
  [6, "Compare rain barrels", "The 50-gallon one fits beside the shed door."],
  [8, "Check the shed permit", "None is needed under 120 square feet."],
  [9, "Look up tick season", "It peaks in late May, so treat the dog by the first."],
  [13, "Compare car roof boxes", "Renting is cheaper for fewer than three trips."],
  [15, "Find the cabin's old invoices", "Last year was $1,140 with the extra night."],
  [18, "Plan a week of dinners", "Five dinners from one shop, about $74."],
  [21, "Compare running shoes", "The wide fit is made in one of the two you liked."],
  [24, "Find a dentist nearby", "One is taking new patients in two weeks."],
  [27, "Build a 10K training plan", "Three runs a week for eleven weeks."],
  [33, "Compare phone plans", "Switching saves $18 a month with the same coverage."],
  [38, "Fix the leaking tap", "It needs a new cartridge, a $12 part."],
  [44, "Find Sam a birthday gift", "The enamel camp set was in stock."],
];

const ROOF = new Set([
  "Price the roof plywood",
  "Sketch the roof overhang",
  "Read back the race rules",
]);

export function longDone(world: ChatWorld, ferryMs: number, pricesMs: number, now: number): void {
  pastHelper(
    world,
    {
      id: "ferry",
      title: "Look into the July ferry",
      asked: "Find out when the ferry opens bookings for July 11 and what a car costs.",
      outcome: "Bookings open May 12 at 9 am, and a roof box adds $14 each way.",
      result: FERRY,
      work: [
        { use: "web_search", on: "ferry bookings July 11" },
        { use: "web_fetch", on: "ferry.example/fares" },
        { say: "Bookings open 60 days out. I'm checking the rate for a car with a roof box." },
        { use: "web_fetch", on: "ferry.example/vehicles" },
      ],
    },
    ferryMs,
    6 * MIN,
  );
  pastHelper(
    world,
    {
      id: "shingles",
      title: "Compare shingle prices",
      asked:
        "Find today's price for both shingle brands at stores within 15 miles, and note which stores have three bundles from one lot. Check stock by store, not the national page, and leave out marketplace sellers.",
      outcome: "Ridgeline is cheapest at the closest store, $35.70 a bundle.",
      result: SHINGLE_PRICES,
      work: [
        { use: "read", on: "shed-roof.md" },
        { use: "web_search", on: "Ridgeline shingles in stock" },
        { use: "web_fetch", on: "store.example/ridgeline" },
        { say: "The national page says in stock, but that is not per store. Asking each one." },
        { use: "browser", on: "Stock at the closest store" },
        { use: "browser", on: "Stock at the second store" },
        { use: "write", on: "shingle-prices.md" },
      ],
    },
    pricesMs,
    3 * MIN,
  );
  for (const [i, [daysAgo, title, outcome]] of PAST.entries()) {
    pastHelper(
      world,
      {
        id: `past-${i}`,
        title,
        outcome,
        team: ROOF.has(title) ? "roof" : undefined,
        asked: `${title}. Keep it short.`,
        result: `${outcome}\n\nTwo sources agree on this.`,
        work: [
          { use: "web_search", on: title.toLowerCase() },
          { say: outcome },
          { use: "write", on: "notes.md" },
        ],
      },
      now - daysAgo * DAY - i * 7 * MIN,
      (2 + (i % 5)) * MIN,
    );
  }
}

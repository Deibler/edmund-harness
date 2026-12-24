import type { SortedTopic } from "../../src/topics/store.ts";

/**
 * What the invented person and Edmund have been talking about, matter by
 * matter. Each stretch of talk becomes texts, and a stretch of its topic.
 */
/** The next time that day of the year comes round. */
function next(month: number, day: number): string {
  const now = new Date();
  const passed = new Date(now.getFullYear(), month - 1, day + 1) < now;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear() + (passed ? 1 : 0)}-${two(month)}-${two(day)}`;
}

export type Matter = Omit<SortedTopic, "id" | "spans"> & {
  talks: Array<{ daysAgo: number; hour: number; lines: string[] }>;
};

/** A line starting with ">" is Edmund's. */
export const MATTERS: Matter[] = [
  {
    title: "Ferry for the cabin",
    summary: "Bookings open May 12 at 9 am. Edmund needs to know if you are taking the roof box.",
    area: "travel",
    state: "waiting",
    facts: [
      { label: "Crossing", value: "July 11 to 18" },
      { label: "Best boat", value: "10:30 am" },
      { label: "Roof box", value: "$14 more each way" },
    ],
    day: { label: "Bookings open", date: next(5, 12) },
    next: "No roof box this year.",
    talks: [
      {
        daysAgo: 12,
        hour: 19,
        lines: [
          "Sam and I have the cabin July 11 to 18 again",
          "> Good week for it. Want me to look into the ferry? It filled up early last year.",
          "Yes please, with the car",
          "> On it. I'll check when bookings open and what the car costs.",
        ],
      },
      {
        daysAgo: 3,
        hour: 18,
        lines: [
          "Did you find out about the ferry",
          "> Bookings open May 12 at 9 am, and the 10:30 boat fills first. A roof box puts you on the tall-vehicle rate, $14 more each way. Are you taking it this year?",
        ],
      },
    ],
  },
  {
    title: "10K training",
    summary: "You ran 6 km in 34:10, your best pace yet. Next is a slow 5 km on Tuesday.",
    area: "health",
    state: "open",
    facts: [
      { label: "Best 6 km", value: "34:10" },
      { label: "Pace", value: "5:42 a km" },
    ],
    day: { label: "Race day", date: next(3, 14) },
    next: "How should I pace Tuesday?",
    talks: [
      {
        daysAgo: 26,
        hour: 7,
        lines: [
          "I signed up for a 10k. March 14",
          "> Eleven weeks is plenty. Three runs a week will do it: one easy, one fast, one long.",
          "Can you make me a plan",
          "> Done, it's in your files. Tuesday easy, Thursday fast, Sunday long.",
        ],
      },
      {
        daysAgo: 1,
        hour: 8,
        lines: [
          "ran 6k this morning, 34:10",
          "> 5:42 a km, your best at that distance. Your plan has you easy tomorrow, so keep it slow.",
        ],
      },
    ],
  },
  {
    title: "Sam's birthday present",
    summary: "Down to the enamel kettle or the bird feeder. The birthday is on the 19th.",
    area: "people",
    state: "open",
    facts: [{ label: "Budget", value: "$60" }],
    day: { label: "Sam's birthday", date: next(1, 19) },
    next: "Let's go with the kettle.",
    talks: [
      {
        daysAgo: 6,
        hour: 21,
        lines: [
          "Ideas for Sam's birthday? around $60",
          "> Three that fit: a window bird feeder, since the old one broke at the cabin. A good enamel kettle. Or a day pass to the climbing gym for two.",
          "Not climbing. The other two are good",
          "> Then it's the feeder or the kettle. The feeder needs ordering by the 12th to be there in time.",
        ],
      },
    ],
  },
  {
    title: "Hall paint",
    summary: "Pale Oak in eggshell. There is half a gallon left for touch-ups.",
    area: "home",
    state: "finished",
    facts: [{ label: "Color", value: "Pale Oak, eggshell" }],
    day: null,
    next: null,
    talks: [
      {
        daysAgo: 40,
        hour: 12,
        lines: [
          "What was that paint color we picked for the hall?",
          "> Pale Oak, eggshell. You bought two gallons on the 3rd and used about one and a half.",
        ],
      },
    ],
  },
  {
    title: "Weeknight chili",
    summary: "Six quarts, no cilantro. It freezes well for three months.",
    area: "food",
    state: "finished",
    facts: [{ label: "Makes", value: "6 quarts" }],
    day: null,
    next: null,
    talks: [
      {
        daysAgo: 17,
        hour: 17,
        lines: [
          "I have ground turkey, two cans of beans and a sad pepper",
          "> That's a chili. Brown the turkey hard first, then the pepper, then everything else for 40 minutes.",
          "Can I freeze half",
          "> Yes, three months. Leave out any sour cream until you reheat it.",
        ],
      },
    ],
  },
];

/** Small things that are not a topic of anything. */
export const SMALL_TALK: Array<[string, string]> = [
  ["Is the hardware store open Sunday?", "It is, 9 to 5. They close at 4 on holidays."],
  ["remind me to move the car before 8", "Done. I'll text you at 7:40."],
  [
    "Is it going to rain on the ride home?",
    "Light rain from about 5:30. If you leave by 5 you should beat it.",
  ],
  [
    "How long do hard boiled eggs keep",
    "A week in the fridge, still in the shell. Peeled, eat them within a couple of days.",
  ],
  ["Did the package come", "Tracking says delivered at 2:14, front porch."],
];

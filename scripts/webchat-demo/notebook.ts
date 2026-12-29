/**
 * What Edmund keeps about the invented person. Real notes live in the
 * harness's own persona folder, so the demo reads these instead.
 */
const OPEN = [
  "**Roof box**: asked on Dec 20 whether they take it this year. No answer yet.",
  "**Shingle lot numbers**: the store has nine bundles; ask that three match. (2026-12-22)",
  "**Cabin check-in**: the email to the owner is drafted, not sent. (2026-12-23)",
  "**Race hotel**: wants quiet and within a mile of the start. (2026-12-21)",
];
const SETTLED = [
  "**Shingles** [decided 2026-12-23]: Ridgeline, three bundles. The shed is sheltered, so the extra wind rating is not worth $16.50.",
  "**Shed permit** [decided 2026-12-18]: none needed under 120 square feet.",
  "**Metal roof** [ruled out 2026-12-12]: too loud under the bedroom window.",
  "**Ferry boat** [decided 2026-12-11]: the 10:30, if there is room.",
  "**Night runs** [ruled out 2026-11-30]: the path has no lights.",
];
const LEARNED = [
  "Reads the last line of a long message first, so the answer goes there.",
  "Buys the closest option unless the saving is over about ten percent.",
  "Measures twice and photographs every step; asks before cutting, never after.",
  "Is happier with a plan that has a spare hour in it.",
  "Finds the forecast more useful as hours than as a percentage.",
  "Forgets the drill batteries. A reminder the evening before works.",
  "Would rather be told a price is a guess than be given a wrong one.",
  "Keeps receipts in the glove box and photographs them on Sundays.",
  "Runs better on days after an early dinner, by their own times.",
  "Asks for a table when comparing and for one sentence when deciding.",
];
const DAYS = ["2026-12-21", "2026-12-17", "2026-12-09", "2026-11-28", "2026-11-14", "2026-10-30"];

const list = (lines: string[]) => lines.map((l) => `- ${l}`).join("\n");

export const NOTEBOOK = `# Robin

## Right now
${list([
  "Rebuilding the garden shed. The frame is up, the roof is next.",
  "Training for a 10K on the second Saturday in March.",
  "Has the cabin with Sam from July 11 to 18.",
])}

## Preferences
${list([
  "Short answers, numbers first.",
  "Coffee, never tea. No cilantro.",
  "Weekday mornings before 9 are for running: do not text then.",
  "Prices with tax, distances in miles, runs in kilometers.",
])}

## People
${list(["**Sam**: sibling. Shares the cabin in July and the ladder all year.", "**Dana**: owns the cabin. Answers email within a day."])}

## Open Items
${list(OPEN)}

## Settled
${list(SETTLED)}

## Standing Rules
${list([
  "Say when a price was checked.",
  "Never book anything without a yes on that exact booking.",
  "Send files for the desk to the website, not to Messages.",
])}

## What I've Learned
${list(DAYS.flatMap((d) => LEARNED.map((l) => `${l} (${d})`)))}
`;

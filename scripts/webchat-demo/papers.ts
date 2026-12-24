/** What the invented person has been given: a list, a page, a letter. */

export const ROOF_LIST = `# Shed roof: what to buy

| Item | Quantity | Price |
|---|---:|---:|
| 1/2 in. plywood, 4x8 | 4 | $118.00 |
| Drip edge, 10 ft | 4 | $31.60 |
| Architectural shingles | 3 bundles | $107.10 |

Buy the drip edge first. The shingles can wait for a dry weekend.
`;

export const SHINGLE_PRICES = `Six stores within 15 miles, checked today.

| Store | Ridgeline | Northfield |
|---|---:|---:|
| Closest, 2 miles | **$35.70** | $41.20 |
| Second, 6 miles | $36.90 | $40.10 |
| Third, 11 miles | $38.50 | out of stock |

The closest store has nine Ridgeline bundles from one lot, so the colors will match.
`;

export const FERRY = `The ferry takes bookings 60 days out. For a July 11 crossing that is **May 12, at 9 am**. The 10:30 boat fills first, and a car with a roof box pays the tall-vehicle rate, $14 more each way.
`;

export const TRAINING_PAGE = `<!doctype html><title>Training plan</title><style>body{font:16px system-ui;margin:2rem;max-width:40rem}td{padding:.4rem 1rem .4rem 0}</style>
<h1>10K plan</h1><table><tr><td>Tuesday</td><td>5 km easy</td></tr><tr><td>Thursday</td><td>6 x 400 m</td></tr><tr><td>Sunday</td><td>8 km long run</td></tr></table>`;

export const COMPARISON = `They are closer than the prices suggest.

| | Ridgeline | Northfield |
|---|---|---|
| Per bundle | $35.70 | $41.20 |
| Wind rating | 110 mph | 130 mph |
| Warranty | 25 years | 30 years |

**I'd buy Ridgeline.** The shed is sheltered on two sides, so the extra wind rating does little for you, and it saves $16.50 across three bundles.

Two things to check before you pay:

1. That all three bundles share a lot number, or the colors can differ.
2. That the store cuts \`drip edge\` to length. It saves you a trip.`;

export const CABIN_EMAIL = `Here's one that is friendly and easy to say yes to:

\`\`\`email
Subject: Friday check-in for July 11?

Hi Dana,

Sam and I have the cabin from Saturday, July 11. Would it be possible to check in on the Friday evening instead, around 7? We're happy to pay for the extra night.

If Friday is taken, Saturday works just as well.

Thank you,
Robin
\`\`\``;

export const ROOF_COSTS = {
  Costs: [
    ["Item", "Quantity", "Each", "Total"],
    ["1/2 in. plywood, 4x8", 4, 29.5, 118],
    ["Drip edge, 10 ft", 4, 7.9, 31.6],
    ["Architectural shingles", 3, 35.7, 107.1],
    ["Total", "", "", 256.7],
  ],
  "Shingles by store": [
    ["Store", "Miles", "Ridgeline", "Northfield"],
    ["Closest", 2, 35.7, 41.2],
    ["Second", 6, 36.9, 40.1],
    ["Third", 11, 38.5, "out of stock"],
  ],
};

export const PERMIT = [
  "Shed permit checklist",
  "Under 120 square feet: no permit needed.",
  "Keep it 5 feet from the back fence.",
  "Height to the ridge: 12 feet at most.",
  "Call before you dig for the footings.",
];

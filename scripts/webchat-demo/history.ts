/** The invented months the demo opens on. Nobody in them is real. */
import { statSync } from "node:fs";
import { PastTurns } from "../../src/webchat/past-turns.ts";
import { type ChatWorld, PEOPLE, dmOf, keyOf } from "../../tests/helpers/chat-world.ts";
import { pdf, workbook } from "../../tests/helpers/workbook.ts";
import { atWork, longDone } from "./crew.ts";
import { floorDone, roofAtWork } from "./jobs.ts";
import { CABIN_EMAIL, COMPARISON, PERMIT, ROOF_COSTS, ROOF_LIST, TRAINING_PAGE } from "./papers.ts";
import { picture } from "./picture.ts";
import { MATTERS, SMALL_TALK } from "./talk.ts";
import { fillTasks } from "./tasks.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const { operator } = PEOPLE;
const chat = dmOf(operator.handle);
const key = keyOf(operator.handle);

export function fill(world: ChatWorld, now: number): void {
  const you = (text: string | null, atMs: number, more = {}) =>
    world.text(chat, { from: operator.handle, text, atMs, ...more });
  const edmund = (text: string | null, atMs: number, more = {}) =>
    world.text(chat, { from: null, text, atMs, ...more });
  const on = (daysAgo: number, hour: number) =>
    new Date(now - daysAgo * DAY).setHours(hour, 12, 0, 0);

  for (let day = 60; day > 6; day -= 3) {
    const [asked, answered] = SMALL_TALK[day % SMALL_TALK.length]!;
    you(asked, on(day, 14));
    edmund(answered, on(day, 14) + 20_000);
  }
  const topics = MATTERS.map(({ talks, ...topic }) => ({
    ...topic,
    id: null,
    spans: talks.map(({ daysAgo, hour, lines }): [number, number] => {
      const from = on(daysAgo, hour);
      for (const [i, line] of lines.entries()) {
        if (line.startsWith("> ")) edmund(line.slice(2), from + i * MIN);
        else you(line, from + i * MIN);
      }
      return [from, from + (lines.length - 1) * MIN];
    }),
  }));

  you("Do I need a permit for the shed", on(5, 11));
  edmund("Not under 100 square feet. Here is what to check before you start.", on(5, 11) + 40_000, {
    files: [{ name: "Shed permit checklist.pdf", content: pdf(PERMIT) }],
  });
  you("Can you make the training plan a page I can open on my phone", on(3, 19));
  edmund("Done. It ticks off each run as you go.", on(3, 19) + 2 * MIN, {
    files: [{ name: "training-plan.html", content: TRAINING_PAGE }],
  });

  const first = now - 2 * DAY - 4 * HOUR;
  you("Here's the shed so far", first, {
    files: [{ name: "shed.png", content: picture(1200, 800, [196, 170, 132], [72, 96, 84]) }],
  });
  edmund("Frame looks square. That ridge board is a good size for the span.", first + 25_000);
  const asked = you("What do I need for the roof", first + 2 * MIN);
  const list = edmund(
    "Four sheets of plywood, drip edge and three bundles of shingles. About $257. I wrote up a list.",
    first + 3 * MIN,
    { replyTo: asked, files: [{ name: "shed-roof.md", content: ROOF_LIST }] },
  );
  world.tapback(chat, list, operator.handle, 2000, first + 4 * MIN);
  const sketch = picture(900, 600, [240, 226, 200], [184, 101, 27]);
  edmund("And a sketch of it with the overhang.", first + 6 * MIN, {
    files: [{ name: "shed-sketch.png", content: sketch }],
  });

  const costs = world.sandboxFile(
    operator.handle,
    "Shed roof costs.xlsx",
    workbook(ROOF_COSTS),
    now - 89 * MIN,
  );

  // The same conversation, carried on from the website this morning.
  const { store } = world.deps;
  const from = now - 3 * HOUR;
  const mine = store.receive({
    sessionKey: key,
    chatGuid: chat,
    fromHandle: operator.handle,
    files: [],
    clientId: "demo-first-message",
    body: "At my desk now. Can you compare the two shingle brands from the list?",
    rowId: -1,
    atMs: from,
  });
  store.settle([mine.message.guid]);
  const say = (body: string, atMs: number) =>
    store.say({ sessionKey: key, chatGuid: chat, atMs, body });
  say("Yes. I'll check today's prices at the stores near you too.", from + 25_000);
  say(COMPARISON, from + 4 * MIN);
  you("Can you write the cabin owner an email asking for a Friday check-in", from + 60 * MIN);
  say(CABIN_EMAIL, from + 61 * MIN);
  you("And put the roof costs in a spreadsheet", now - 90 * MIN);
  store.say({
    sessionKey: key,
    chatGuid: chat,
    atMs: now - 89 * MIN,
    body: "Here it is. The second sheet has the shingle prices by store.",
    files: [{ name: "Shed roof costs.xlsx", path: costs, bytes: statSync(costs).size }],
  });
  you("Text me when the store opens", now - 40 * MIN);
  edmund("Will do. They open at 10.", now - 40 * MIN + 8_000);
  you("Work out Saturday for me: when to start, and what to buy", now - 13 * MIN);
  edmund(
    "On it. Three agents are working on Saturday: the forecast, the prices, and a plan that starts once the forecast is in. I'll text you the plan.",
    now - 12 * MIN + 20_000,
  );

  world.deps.topics.keep(
    key,
    [
      ...topics,
      {
        id: null,
        title: "Shed roof",
        summary:
          "Buy Ridgeline shingles, $257 for everything. Edmund texts you when the store opens.",
        area: "projects",
        state: "open",
        facts: [
          { label: "Total", value: "$257" },
          { label: "Shingles", value: "$35.70 a bundle" },
        ],
        day: null,
        next: "What should I buy first?",
        spans: [
          [first, first + 4 * MIN],
          [from, from + 4 * MIN],
        ],
      },
    ],
    { throughMs: now, caughtUp: true },
  );
  longDone(world, on(12, 19) + 4 * MIN, from + 20_000, now);
  fillTasks(world, now);
  atWork(world);
  floorDone(world, now - 26 * HOUR);
  roofAtWork(world, now - 12 * MIN);
  workedOn(world, [
    [from, from + 25_000, ["reading your notes", "searching the web"]],
    [from + 25_000, from + 4 * MIN, ["giving a job to an agent", "reading a page"]],
    [from + 60 * MIN, from + 61 * MIN, ["reading your notes"]],
    [now - 90 * MIN, now - 89 * MIN, ["reading files", "editing files", "editing files"]],
  ]);
  things(world, now);
}

/** What he did on the way to what he said. */
function workedOn(
  world: ChatWorld,
  turns: Array<[from: number, to: number, steps: string[]]>,
): void {
  const past = new PastTurns(world.deps.store.db);
  for (const [startedMs, endedMs, labels] of turns) {
    const each = (endedMs - startedMs - 2_000) / labels.length;
    const steps = labels.map((label, i) => ({
      label,
      startedMs: startedMs + 1_000 + i * each,
      endedMs: startedMs + 1_000 + (i + 1) * each,
    }));
    past.add(key, { id: `past-${startedMs}`, startedMs, endedMs, steps });
  }
}

function things(world: ChatWorld, now: number): void {
  const { crons } = world.deps;
  // As `schedule_reminder` sets them: a job without one has its words left out.
  const gracePeriodMs = HOUR / 2;
  crons.create({
    sessionKey: key,
    systemEvent: "Text when the hardware store opens",
    gracePeriodMs,
    schedule: { kind: "once", atMs: now + 2 * HOUR },
  });
  crons.create({
    sessionKey: key,
    systemEvent: "Ask how the long run went",
    gracePeriodMs,
    schedule: {
      kind: "cron",
      expr: "0 17 * * 0",
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
  for (const [i, systemEvent] of REMINDERS.entries()) {
    const atMs = now + Math.ceil(i / 2) * DAY + (3 + i) * HOUR;
    crons.create({ sessionKey: key, systemEvent, gracePeriodMs, schedule: { kind: "once", atMs } });
  }
}

const REMINDERS = [
  "Water the seedlings",
  "Take the bins out before dark",
  "Order the drip edge",
  "Call the dentist about Thursday",
  "Bring the ladder back to Sam",
  "Check the tire pressure before the drive",
  "Renew the library books",
  "Buy a card for the neighbors",
  "Charge the drill batteries for Saturday",
];

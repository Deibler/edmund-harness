/** The tasks the demo opens with: one just answered, one with an agent on it, one closed. */
import { taskKey } from "../../src/sessions/key.ts";
import { PastTurns } from "../../src/webchat/past-turns.ts";
import { TaskStore } from "../../src/webchat/tasks.ts";
import { type ChatWorld, PEOPLE, dmOf, keyOf } from "../../tests/helpers/chat-world.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const { operator } = PEOPLE;
const key = keyOf(operator.handle);

type Demo = { id: string; title: string; hoursAgo: number; closed?: boolean; lines: string[] };

export const HOTEL_TASK = "7b2f6a10-3c1d-4e5f-8a90-1b2c3d4e5f60";
const id = (n: number) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;

/** A line starting with ">" is Edmund's. */
const TASKS: Demo[] = [
  {
    id: id(1),
    title: "Reply to the landlord",
    hoursAgo: 0.4,
    lines: [
      "I need to answer this email from my landlord. They want to raise the rent by $150 from March",
      "> What would you be happy with? And how long have you been there?",
      "3 years, always paid on time. I'd take $75",
      "> Here is a reply that asks for $75 and says why:\n\n```email\nSubject: Rent from March\n\nHi Dana,\n\nThank you for letting me know early. I have been here three years and have always paid on time, and I would like to stay.\n\nWould you consider an increase of $75 a month? I would sign for another year at that rate.\n\nBest,\nAlex\n```\n\nWant it firmer, or shall we leave it friendly?",
    ],
  },
  {
    id: HOTEL_TASK,
    title: "Hotel for the race",
    hoursAgo: 2,
    lines: [
      "Find me a quiet hotel near the start of the 10k",
      "> I'll look within a mile of the start, for the night of March 13. An agent is checking which ones have early breakfast.",
    ],
  },
  {
    id: id(3),
    title: "Budget for the new year",
    hoursAgo: 50,
    lines: [
      "Help me make a simple monthly budget",
      "> Start with four numbers: what comes in, rent, food, and everything that repeats. Send me those and I'll put them in a sheet.",
      "4,200 in, 1,650 rent, about 500 food, 260 for the rest",
      "> That leaves $1,790 a month. I'd put $600 of it aside on payday and split the rest between the cabin and the shed.",
    ],
  },
  {
    id: id(4),
    title: "Slides for Tuesday's meeting",
    hoursAgo: 120,
    closed: true,
    lines: [
      "Can you tidy up these slides",
      "> Done. I cut them from 14 to 8 and kept your numbers.",
    ],
  },
];

export function fillTasks(world: ChatWorld, now: number): void {
  const { store } = world.deps;
  const tasks = new TaskStore(store.db);
  const chatGuid = dmOf(operator.handle);
  const past = new PastTurns(store.db);
  let rowId = -10;
  for (const { id, title, hoursAgo, closed, lines } of TASKS) {
    const sessionKey = taskKey(key, id);
    const from = now - hoursAgo * HOUR - lines.length * MIN;
    for (const [i, line] of lines.entries()) {
      const atMs = from + i * MIN;
      if (line.startsWith("> ")) {
        store.say({ sessionKey, chatGuid, atMs, body: line.slice(2) });
        const [startedMs, endedMs] = [atMs - 20_000, atMs];
        const steps = [{ label: "reading your notes", startedMs, endedMs }];
        past.add(sessionKey, { id: `${id}-${i}`, startedMs, endedMs, steps });
        continue;
      }
      tasks.write(key, id, line, atMs);
      const { message } = store.receive({
        sessionKey,
        chatGuid,
        fromHandle: operator.handle,
        files: [],
        clientId: `${id}-${i}`,
        body: line,
        rowId: rowId--,
        atMs,
      });
      store.settle([message.guid]);
    }
    tasks.name(key, id, title);
    if (hoursAgo > 1) tasks.see(key, id, now);
    if (closed) tasks.setClosed(key, id, true);
  }
}

/** What is set for later, as a person reads it: which jobs, when they come back, and in whose words. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Scheduled } from "../dashboard/server/chat/types.ts";
import { cronWords } from "../dashboard/user-web/src/lib/cron.ts";
import type { JobInput } from "../src/cron/types.ts";
import { visibleJobs } from "../src/cron/visible.ts";
import { DEADLINE_PREFIX } from "../src/persona/maintainer.ts";
import { reminderItems } from "../src/webchat/plain/reminders.ts";
import { startPlainWords } from "../src/webchat/plain/start.ts";
import { PlainStore } from "../src/webchat/plain/store.ts";
import { ChatSite } from "./helpers/chat-site.ts";
import { PEOPLE, keyOf } from "./helpers/chat-world.ts";

test("a schedule is said in words, and never shown as it is written", () => {
  const said: Record<string, string> = {
    "0 9 * * *": "daily at 9:00 AM",
    "30 6 * * 1-5": "weekdays at 6:30 AM",
    "0 0 * * 0,6": "weekends at 12:00 AM",
    "15 18 * * 7": "every Sunday at 6:15 PM",
    "0 8,20 * * *": "daily at 8:00 AM and 8:00 PM",
    "0 7 * * 1,3,5": "every Monday, Wednesday and Friday at 7:00 AM",
    "0 9 1 * *": "monthly on the 1st at 9:00 AM",
    "0 9 12 * *": "monthly on the 12th at 9:00 AM",
    "0 9 23 * *": "monthly on the 23rd at 9:00 AM",
    "0 9 28 9 *": "every year on September 28 at 9:00 AM",
    "*/15 * * * *": "every 15 minutes",
    "0 */2 * * *": "every 2 hours",
    "5 * * * *": "every hour",
  };
  for (const [expr, words] of Object.entries(said))
    expect([expr, cronWords(expr)]).toEqual([expr, words]);
  for (const odd of ["", "@daily", "0 9 * * 1#2", "1-5 9-17 1,15 */3 2", "0 9 1 13 *"]) {
    expect(cronWords(odd)).toBe("again and again");
  }
});

const SAM = PEOPLE.friend.handle;
let site: ChatSite;
beforeEach(() => {
  site = new ChatSite();
});
afterEach(() => site.close());

const HOUR = 60 * 60_000;
const set = (systemEvent: string, over: Partial<JobInput> = {}) =>
  site.world.deps.crons.create({
    sessionKey: keyOf(SAM),
    systemEvent,
    schedule: { kind: "once", atMs: Date.now() + HOUR },
    // What `schedule_reminder` gives every job it makes.
    gracePeriodMs: HOUR / 2,
    ...over,
  });
const listed = async () => {
  const { cookie } = site.world.signIn(SAM);
  return (await site.json<{ items: Scheduled[] }>("/api/schedules", cookie)).items;
};
const bare = { gracePeriodMs: null };

test("each reminder comes with its plain words once it has them", async () => {
  const { crons, store } = site.world.deps;
  const known = set("Open /notes/ferry.md, then tell Sam the bookings are open.");
  set("Water the ferns.");
  const jobs = visibleJobs(crons, keyOf(SAM));
  expect(jobs).toHaveLength(2);
  const [{ key }] = reminderItems(
    jobs.filter((j) => j.id === known.id),
    false,
  ) as [{ key: string }];
  const words = { title: "Ferry bookings", line: "He tells you that they are open." };
  new PlainStore(store.db).keep(keyOf(SAM), [{ key, ...words }]);
  expect((await listed()).map((i) => i.plain).sort()).toEqual([words, null]);
});

test("every job but his own nudges is listed, and what it says only when it is known to be theirs", async () => {
  set("Water the ferns.\nThe key is under the third pot.");
  set(
    '[PORTAL_SCHEDULE] A task the user set up THEMSELVES: "Tell me the "real" news". Do it.',
    bare,
  );
  set(`${DEADLINE_PREFIX} Renew the passport — due 2027-02-01.`, { ...bare, harnessWritten: true });
  set('[BROWN_NOSE]{"text":"a surprise for Sam","reason":"their birthday"}');
  set("Find what Robin said of Sam and write it up.", { agent: { engine: "model" } });
  // One whose grace was taken off may be a reminder all the same: it does not vanish.
  set("Ask Robin's landlord again.", {
    ...bare,
    schedule: { kind: "cron", expr: "0 9 * * *" },
  });
  set("A message from Robin's conversation, passed on: do not tell Sam", bare);
  set("[Something new] about Robin that nobody has thought of yet", bare);
  set("[POKE] say something to Robin", bare);
  set("Self-poke: look at Robin's oven", bare);
  set("[Kitchen · Robin's] Call kitchen_onboard and do what it says.", { harnessWritten: true });

  const items = await listed();
  const unsaid = ["Something Edmund will do", false];
  expect(items.map((i) => [i.title, i.mine]).sort()).toEqual([
    ["Queued note from Edmund", false],
    ...[unsaid, unsaid, unsaid, unsaid],
    ['Tell me the "real" news', true],
    ["Water the ferns.", false],
    ["[Deadline] Renew the passport — due 2027-02-01.", false],
  ]);
  for (const item of items)
    expect(Object.keys(item).sort()).toEqual(
      ["id", "mine", "nextFireMs", "plain", "schedule", "status", "title"].sort(),
    );
  const all = JSON.stringify(items);
  for (const hidden of ["third pot", "surprise", "birthday", "Robin", "THEMSELVES"])
    expect(all).not.toContain(hidden);
});

test("what he holds back is not given to the model that words the rest, nor what an agent is told", () => {
  const { config, agents, crons, store } = site.world.deps;
  const asked: string[] = [];
  const keeper = startPlainWords(config, store.db, { agents, crons }, async ({ input }) => {
    asked.push(input);
    return null;
  });
  set("Water the ferns.");
  set('[BROWN_NOSE]{"text":"a surprise for Sam"}');
  set("Find what Robin said of Sam.", { agent: { engine: "model" } });
  set("Passed on from Robin.", bare);
  const { operator } = PEOPLE;
  set("Price the shingles.", { sessionKey: keyOf(operator.handle), agent: { engine: "model" } });
  try {
    keeper.opened(keyOf(SAM));
    keeper.opened(keyOf(operator.handle));
  } finally {
    keeper.close();
  }
  expect(asked.join("\n")).toContain("Water the ferns.");
  expect(asked.join("\n")).not.toContain("surprise");
  expect(asked.join("\n")).not.toContain("Robin");
  expect(asked.join("\n")).toContain("Price the shingles.");
});

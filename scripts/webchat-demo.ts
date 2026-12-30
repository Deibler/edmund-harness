/**
 * The website on this machine with invented people and a stand-in for Edmund:
 * for working on the page and for screenshots. Nothing real is read or sent.
 *
 *   bun scripts/webchat-demo.ts [--port 4890] [--dist dashboard/user-web/dist]
 *
 * It prints a link that signs in. What is written there gets a made-up reply,
 * with steps; "agent" in it sends off an agent, "team" three on one job, "fail" ends badly, "away"
 * takes Edmund away for eight seconds, "text me" answers in Messages, "long"
 * gets an answer longer than the window, and "LOCKDOWN" is refused.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chatApp } from "../dashboard/server/chat/app.ts";
import { shelvesOf } from "../dashboard/server/chat/notes.ts";
import { jobLinkPath } from "../src/agents/job-links.ts";
import { JobStore } from "../src/agents/job-store.ts";
import { taskKey } from "../src/sessions/key.ts";
import type { SubmitRequest } from "../src/webchat/door.ts";
import { PastTurns } from "../src/webchat/past-turns.ts";
import { readNotebook } from "../src/webchat/plain/notebook.ts";
import { TaskStore, firstWords } from "../src/webchat/tasks.ts";
import type { LiveTurn } from "../src/webchat/wire.ts";
import { FakeDaemon } from "../tests/helpers/chat-site.ts";
import { ChatWorld, PEOPLE, dmOf, keyOf } from "../tests/helpers/chat-world.ts";
import { helperFiles } from "./webchat-demo/helper.ts";
import { fill } from "./webchat-demo/history.ts";
import { groupAtWork, teamNow } from "./webchat-demo/jobs.ts";
import { NOTEBOOK } from "./webchat-demo/notebook.ts";

const { values } = parseArgs({
  options: { port: { type: "string", default: "4890" }, dist: { type: "string" } },
});
const origin = `http://localhost:${values.port}`;
const daemon = new FakeDaemon();
const world = new ChatWorld(daemon.door, { origin });
world.deps.distDir = values.dist ?? join(import.meta.dir, "../dashboard/user-web/dist");
fill(world, Date.now());
const tasks = new TaskStore(world.deps.store.db);

const REPLY = `Here is the short version.

**Yes, Saturday works.** The forecast has it dry from 9 until about 4, with a light wind from the west.

- Plywood first, while there are two of you to lift it.
- Then the drip edge along the eaves, *before* the underlayment.
- Shingles last. Start at the bottom edge and stagger each row by half a tab.

If you want, I can put the steps on one page you can keep open on your phone.`;

const LONG_REPLY = Array.from(
  { length: 9 },
  (_, i) => `## Part ${i + 1}\n\n${REPLY.split("\n\n").slice(1, 3).join("\n\n")}`,
).join("\n\n");

let turns = 0;
/** The threads somebody pressed Stop in. */
const stopped = new Set<string>();
const threadOf = (sessionKey: string, task: string | null) =>
  task ? taskKey(sessionKey, task) : sessionKey;

daemon.door.stop = async (sessionKey: string, task: string | null) => {
  stopped.add(threadOf(sessionKey, task));
  return true;
};
daemon.door.submit = async (req: SubmitRequest) => {
  if (!daemon.up) return { ok: false, status: 503, error: "Edmund is not there." } as never;
  if (req.text === "LOCKDOWN") {
    return { ok: false, status: 409, error: "LOCKDOWN works only as a text." } as never;
  }
  const { sessionKey, task } = req;
  if (task) tasks.write(sessionKey, task, firstWords(req.text), Date.now());
  const { message, fresh } = world.deps.store.receive({
    ...req,
    sessionKey: threadOf(sessionKey, task),
    chatGuid: dmOf(PEOPLE.operator.handle),
    fromHandle: PEOPLE.operator.handle,
    body: req.text,
    rowId: -100 - turns,
    atMs: Date.now(),
  });
  if (fresh) void answer(req);
  return { ok: true as const, id: message.guid };
};

async function answer({ sessionKey: person, task, text, about }: SubmitRequest): Promise<void> {
  const sessionKey = threadOf(person, task);
  const of = task ? { task } : {};
  const asked = text.toLowerCase();
  if (asked.includes("away")) return away();
  const chatGuid = dmOf(PEOPLE.operator.handle);
  world.deps.store.openTurn(sessionKey, chatGuid, about);
  const inMessages = asked.includes("text me");
  const turn: LiveTurn = {
    id: `turn-${++turns}`,
    startedMs: Date.now(),
    replyTo: "website",
    phase: "thinking",
    steps: [],
    text: "",
  };
  // As the daemon does it: what he did is kept, and told with the end.
  const over = (failed = false) => {
    const { id, startedMs, steps } = turn;
    const ended = { id, startedMs, endedMs: Date.now(), steps };
    if (steps.length > 0) new PastTurns(world.deps.store.db).add(sessionKey, ended);
    daemon.emit({ type: "turn", turn: null, ended, ...of, ...(failed ? { failed } : {}) });
  };
  const show = () => daemon.emit({ type: "turn", turn: structuredClone(turn), ...of });
  stopped.delete(sessionKey);
  show();
  await Bun.sleep(900);
  const steps = asked.includes("agent")
    ? ["reading your notes", "giving a job to an agent"]
    : asked.includes("quick")
      ? []
      : ["reading your notes", "checking the forecast"];
  for (const label of steps) {
    turn.phase = "working";
    turn.steps.push({ label, startedMs: Date.now(), endedMs: null });
    show();
    await Bun.sleep(1_100);
    turn.steps.at(-1)!.endedMs = Date.now();
  }
  if (asked.includes("agent")) void helper(task ?? undefined);
  if (asked.includes("team")) void teamNow(world, task ?? undefined);
  if (asked.includes("fail")) return over(true);
  if (inMessages) {
    world.text(chatGuid, { from: null, text: "Here you go, in Messages.", atMs: Date.now() });
    return over();
  }
  turn.phase = "responding";
  show();
  for (const word of (asked.includes("long") ? LONG_REPLY : REPLY).split(/(?<=\s)/)) {
    if (stopped.has(sessionKey)) break;
    daemon.emit({ type: "text", id: turn.id, from: turn.text.length, text: word, ...of });
    turn.text += word;
    await Bun.sleep(asked.includes("long") ? 7 : 22);
  }
  if (turn.text) world.deps.store.say({ sessionKey, chatGuid, body: turn.text });
  // As the daemon does it: the message is there before the turn is over.
  await Bun.sleep(450);
  over();
}

async function helper(task?: string): Promise<void> {
  const run = helperFiles(world, {
    id: `helper-${turns}`,
    title: "Compare next week's forecasts",
    task,
    asked: "Compare three forecasts for next Saturday and say when it is likely to stay dry.",
    outcome: "All three agree: dry until 4 pm.",
    result: "All three agree: **dry until 4 pm**, with a light wind from the west.",
    work: [],
  });
  await Bun.sleep(800);
  run.begin();
  run.do({ say: "I'll compare three forecasts, hour by hour." });
  for (const use of ["web_search", "web_fetch", "get_weather", "write"]) {
    run.do({ use, on: "next Saturday" });
    await Bun.sleep(3_000);
  }
  run.end();
}

async function away(): Promise<void> {
  daemon.leave();
  await Bun.sleep(8_000);
  daemon.up = true;
}

const signedIn = () => world.signIn(PEOPLE.operator.handle).cookie.split("=")[1] ?? "";

const app = chatApp(world.deps);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(values.port),
  idleTimeout: 0,
  fetch: (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/api/notes") {
      return Response.json({ shelves: shelvesOf(readNotebook(NOTEBOOK), new Map()) });
    }
    // A signed-in browser for a script taking screenshots, new to the site or not.
    if (pathname === "/demo-cookie") {
      const { handle } = PEOPLE.operator;
      if (req.url.endsWith("?new")) world.newcomer(handle);
      else world.deps.access.setWelcomed(keyOf(handle));
      return new Response(signedIn());
    }
    // A sign-in link for a script to open, for them or for someone else, or its code.
    if (pathname === "/demo-link") {
      const who = req.url.endsWith("?friend") ? PEOPLE.friend : PEOPLE.operator;
      const { ticket, code } = world.deps.access.invite(keyOf(who.handle));
      return new Response(req.url.endsWith("?code") ? code : ticket);
    }
    return app.fetch(req);
  },
});
const group = world.group();
const groupJob = groupAtWork(world, group, Date.now());
const linked = new JobStore(world.deps.agents)
  .list({ within: keyOf(PEOPLE.operator.handle) })
  .find((j) => j.endedAt === null);
const { ticket, code } = world.deps.access.invite(keyOf(PEOPLE.operator.handle));
console.log(`${origin}/open#${ticket}\ncode ${code}`);
if (linked) console.log(`a job ${origin}${jobLinkPath(linked.id)}`);
const key = world.deps.access.groupKey(group);
console.log(`a group ${origin}/group#${key}\nits job ${origin}${jobLinkPath(groupJob)}#${key}`);
process.on("SIGINT", () => {
  server.stop(true);
  world.close();
  process.exit(0);
});
process.on("SIGTERM", () => process.emit("SIGINT"));

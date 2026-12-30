/**
 * Jobs for the demo, each made the way the harness makes one: one that is
 * going on, one that is over, and one that begins while it is watched
 * ("team" in a message).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { postAsHelper } from "../../src/agents/channel.ts";
import { redirectHelper, tellHelper } from "../../src/agents/direct.ts";
import { JobLinks } from "../../src/agents/job-links.ts";
import { JobStore } from "../../src/agents/job-store.ts";
import type { NewTrigger } from "../../src/agents/job-types.ts";
import { endFinishedJobs } from "../../src/agents/news.ts";
import { CHANNEL_TOOLS, agentRecorder } from "../../src/agents/record.ts";
import { fireTriggers } from "../../src/agents/triggers.ts";
import type { Agent } from "../../src/agents/types.ts";
import { taskKey } from "../../src/sessions/key.ts";
import { type ChatWorld, PEOPLE, keyOf } from "../../tests/helpers/chat-world.ts";
import { type Did, event } from "./helper.ts";

const MIN = 60_000;

type Member = {
  role: string;
  task: string;
  /** It began as a copy of the conversation. */
  copy?: boolean;
  /** It starts once this one has finished. */
  after?: string;
};

const NO_TRIGGER = { who: null, topic: null, minutes: null, to: null, text: null } as const;

/** One job, with everything on it told at a moment of its own. */
class DemoJob {
  readonly id: string;
  readonly folder: string;
  private readonly helpers = new Map<string, Agent>();
  private readonly records = new Map<string, ReturnType<typeof agentRecorder>>();
  private at: number;

  constructor(
    private readonly world: ChatWorld,
    private readonly jobs: JobStore,
    about: { title: string; outcome: string; task?: string; group?: string },
    team: Record<string, Member>,
    startedMs = Date.now(),
  ) {
    const person = keyOf(PEOPLE.operator.handle);
    const sessionKey = about.group ?? (about.task ? taskKey(person, about.task) : person);
    this.at = startedMs;
    this.id = jobs.create({ sessionKey, title: about.title, outcome: about.outcome }).id;
    this.folder = `${world.dir}/sandbox/dm_${PEOPLE.operator.handle.replace(/\D/g, "")}`;
    this.set("jobs", "created_at", startedMs, this.id);
    const members = Object.entries(team);
    for (const [name, m] of members) {
      this.add(name, m, members.length > 1 ? `${about.title}: ${name}` : about.title, sessionKey);
    }
  }

  private get agents() {
    return this.world.deps.agents;
  }

  private set(table: "jobs" | "agents", column: string, ms: number, id: string): void {
    this.agents.db.query(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(ms, id);
  }

  private add(name: string, m: Member, title: string, parentSessionKey: string): void {
    const folder = `${this.folder}/agents/${this.id.slice(0, 6)}-${name.toLowerCase()}`;
    mkdirSync(folder, { recursive: true });
    const paths = { resultPath: `${folder}/result.md`, logPath: `${folder}/run.log` };
    writeFileSync(paths.logPath, "");
    const made = this.agents.create(
      {
        parentSessionKey,
        teamId: this.id,
        name,
        title,
        role: m.role,
        task: m.task,
        held: m.after !== undefined,
        copyOf: m.copy ? { session: "demo", argv: [], cwd: folder } : undefined,
      },
      { sandboxPath: folder, ...paths },
    );
    this.set("agents", "spawned_at", this.at, made.id);
    this.helpers.set(name, made);
    this.records.set(
      name,
      agentRecorder(folder, () => this.at),
    );
    if (m.after) this.when("finishes", m.after, { action: "start", to: made.id });
    else this.begin(name);
  }

  private who = (name: string): Agent => this.agents.get(this.helpers.get(name)!.id)!;

  when(event: NewTrigger["when"], who: string | null, does: Partial<NewTrigger>): void {
    const of = who ? this.who(who).id : null;
    const set = { ...NO_TRIGGER, everyTime: false, action: "wake" as const, ...does };
    this.jobs.addTrigger(this.id, { ...set, when: event, who: of }, 0);
  }

  begin(name: string): void {
    // No process of its own: pressing Stop must not end the demo.
    this.agents.claimRunning(this.who(name).id, 0);
  }

  /** What follows happened then. */
  moment(ms: number): this {
    this.at = ms;
    return this;
  }

  now = (): this => this.moment(Date.now());

  /** The posts made by `act` were made at this job's moment. */
  private dated<T>(act: () => T): T {
    const before = this.jobs.lastSeq(this.id);
    const out = act();
    const dated = "UPDATE posts SET at = ? WHERE job_id = ? AND seq > ?";
    this.agents.db.query(dated).run(this.at, this.id, before);
    return out;
  }

  does(name: string, ...work: Did[]): this {
    for (const d of work) this.records.get(name)!.observe(event(d));
    this.agents.heartbeat(this.who(name).id, this.at);
    return this;
  }

  is(name: string, line: string): this {
    this.agents.setStatusLine(this.who(name).id, line);
    return this;
  }

  posts(name: string, post: Parameters<typeof postAsHelper>[2]): number {
    this.does(name, { use: `mcp__edmund-harness__${[...CHANNEL_TOOLS][0]}`, on: "" });
    const said = this.dated(() => postAsHelper(this.jobs, this.who(name), post));
    if (!said.ok) throw new Error(said.why);
    return said.post.seq;
  }

  says = (name: string, text: string) => this.posts(name, { kind: "update", body: { text } });

  found(name: string, conclusion: string, evidence: string, source: string): number {
    const body = { topic: "", conclusion, evidence, source };
    return this.posts(name, { kind: "finding", body });
  }

  asks(name: string, question: string, best_guess: string): number {
    return this.posts(name, { kind: "question", body: { question, best_guess } });
  }

  tells(name: string | null, text: string, replyTo?: number): this {
    const to = name ? this.who(name) : null;
    this.dated(() => tellHelper(this.jobs, { jobId: this.id, to, text, replyTo }));
    return this;
  }

  redirects(name: string, task: string, why: string): this {
    this.dated(() => redirectHelper(this.jobs, this.who(name), task, why));
    return this;
  }

  /** Hands its work in, and what was waiting for that begins. */
  finishes(
    name: string,
    result: string,
    more: { files?: string[]; unchecked?: string } = {},
  ): this {
    const { files = [], unchecked = "" } = more;
    this.posts(name, { kind: "done", body: { result, files, unchecked } });
    const { id } = this.who(name);
    this.agents.finishIfActive(id, "done", 0);
    this.set("agents", "finished_at", this.at, id);
    return this.sweep();
  }

  fails(name: string, why: string): this {
    const { id } = this.who(name);
    this.dated(() => this.agents.finishIfActive(id, "failed", 1, why));
    this.set("agents", "finished_at", this.at, id);
    return this.sweep();
  }

  /** What the daemon looks at every second. */
  private sweep(): this {
    this.dated(() => fireTriggers(this.jobs, this.at));
    for (const a of this.helpers.keys()) {
      const { status, heldAt } = this.who(a);
      if (status === "pending" && heldAt === null) this.begin(a);
    }
    for (const over of endFinishedJobs(this.jobs)) this.set("jobs", "ended_at", this.at, over.id);
    return this;
  }
}

const ROOF: Record<string, Member> = {
  Forecast: {
    role: "When it stays dry on Saturday",
    task: "Compare three hourly forecasts for Saturday and say when it is likely to stay dry. Note where they disagree.",
  },
  Prices: {
    role: "What to buy, and where",
    task: "Find three bundles of Ridgeline from one lot, at a store within 15 miles. Check stock by store, not the national page.",
  },
  Plan: {
    role: "The day, hour by hour",
    task: "Write the plan for Saturday, hour by hour, around what Forecast finds.",
    copy: true,
    after: "Forecast",
  },
};
const HOURLY = "Three hourly forecasts for Saturday. Two put the first rain at 4 PM, one at 3:30.";

/** The roof, a dozen minutes in: one has finished, one waits for an answer. */
export function roofAtWork(world: ChatWorld, startedMs: number): void {
  const jobs = new JobStore(world.deps.agents);
  const about = { title: "Saturday's roof", outcome: "When to start and what to buy" };
  const job = new DemoJob(world, jobs, about, ROOF, startedMs);
  job.when("goes_quiet", null, { minutes: 10 });
  new JobLinks(jobs).give(jobs.get(job.id)!, { title: about.title, about: about.outcome });
  const at = (minutes: number) => job.moment(startedMs + minutes * MIN);
  at(0.3).does(
    "Forecast",
    { say: "I'll take three forecasts and compare them hour by hour." },
    { use: "web_search", on: "Saturday hourly forecast" },
    { use: "web_fetch", on: "weather.example/hourly" },
  );
  at(0.5).does("Prices", { use: "web_search", on: "Ridgeline shingles in stock" });
  at(2).does("Forecast", { use: "web_fetch", on: "sky.example/saturday" });
  at(3.2).found(
    "Forecast",
    "Rain starts around 4 on Saturday, not 6.",
    HOURLY,
    "https://weather.example/hourly",
  );
  at(3.6).says(
    "Prices",
    "The closest store lists nine bundles. I'm asking whether three share a lot number.",
  );
  at(4).does("Prices", { use: "browser", on: "Stock at the closest store" });
  at(4.4).finishes("Forecast", "Dry from 7 AM until about 4 PM, with a light wind from the west.");
  at(5).does("Plan", { use: "read", on: "shed-roof.md" });
  at(5.5).says("Plan", "Then the shingles have to be on by 3. I'll move them before lunch.");
  at(6).does("Plan", { use: "write", on: "saturday-plan.md" });
  at(7.4).redirects(
    "Plan",
    "Plan for two people, not three. Sam can't come until noon.",
    "Sam just texted that.",
  );
  at(7.6).does("Plan", {
    say: "Two people means one lift at a time, so the plywood goes first, while it is cool.",
  });
  at(8).does("Plan", { use: "web_search", on: "how long to shingle 80 square feet" });
  at(9.3).asks("Plan", "Is the ladder yours, or do you rent one?", "Renting one on Friday, $38.");
  at(9.8).is("Plan", "Moving the shingles before lunch").does("Plan", {
    use: "write",
    on: "saturday-plan.md",
  });
  job.is("Prices", "Asking the third store").does("Prices", {
    use: "browser",
    on: "Stock at the third store",
  });
  let turn = 0;
  const stores = ["the third store", "the closest store", "the second store"];
  setInterval(() => {
    const on = stores[turn++ % stores.length]!;
    job.now().does("Prices", { use: "browser", on: `Stock at ${on}` });
    job.does("Plan", { use: turn % 2 ? "read" : "write", on: "saturday-plan.md" });
  }, 6_000).unref();
}

const PLAN_RESULT = `- **8:00** Plywood up while it is cool, both of you
- **9:30** Drip edge along the eaves, then underlayment
- **10:30** Shingles from the bottom edge, half a tab apart
- **3:00** Ridge cap on, an hour before the rain

Ridgeline shingles are $35.70 a bundle at the closest store.`;

/** One that is over, with everything on it. */
export function floorDone(world: ChatWorld, startedMs: number): void {
  const jobs = new JobStore(world.deps.agents);
  const about = { title: "A floor for the shed", outcome: "What to lay, and what it costs" };
  const job = new DemoJob(
    world,
    jobs,
    about,
    {
      Boards: { role: "What stands up to a mower", task: "Compare three floors for a shed." },
      Costs: { role: "What it comes to", task: "Price what Boards settles on.", after: "Boards" },
    },
    startedMs,
  );
  const at = (minutes: number) => job.moment(startedMs + minutes * MIN);
  at(1).does("Boards", { use: "web_search", on: "shed floor for a mower" });
  at(4).found(
    "Boards",
    "Plain 3/4 plywood holds a mower.",
    "Two builders say so.",
    "Builders' guide",
  );
  at(6).finishes("Boards", "Pressure-treated plywood, 3/4 inch, on the joists you have.");
  at(9).does("Costs", { use: "browser", on: "Plywood at the closest store" });
  const path = `${job.folder}/shed-floor.md`;
  writeFileSync(path, "# A floor for the shed\n\nThree sheets of 3/4 plywood, $141.\n");
  at(14).finishes(
    "Costs",
    "Three sheets come to **$141** at the closest store, and one box of deck screws is $12.\n\nThey cut sheets for free, so ask for two at 4 by 6.",
    { files: [path], unchecked: "whether they deliver." },
  );
}

/** What he is doing for a group: a team at work, and one that is done. Returns the first one's id. */
export function groupAtWork(world: ChatWorld, group: string, now: number): string {
  const jobs = new JobStore(world.deps.agents);
  const drive = new DemoJob(
    world,
    jobs,
    { title: "Who drives on Friday", outcome: "Two cars and when to leave", group },
    { Route: { role: "The drive up", task: "When to leave to miss the traffic." } },
    now - 26 * 60 * MIN,
  );
  drive.moment(now - 26 * 60 * MIN + 6 * MIN).finishes("Route", "Leave at 2, or after 7.");
  const start = now - 7 * MIN;
  const cabin = new DemoJob(
    world,
    jobs,
    { title: "A cabin for the weekend", outcome: "Three to choose from", group },
    {
      Cabins: { role: "What is free", task: "Find three cabins that sleep six." },
      Weather: { role: "Which weekend", task: "Which of the two weekends looks drier." },
      Shortlist: { role: "Puts them side by side", task: "Three on one page.", after: "Cabins" },
    },
    start,
  );
  const card = { title: "A cabin for the weekend", about: "Three to choose from" };
  new JobLinks(jobs).give(jobs.get(cabin.id)!, card);
  const at = (minutes: number) => cabin.moment(start + minutes * MIN);
  at(1).does("Cabins", { use: "web_search", on: "cabins that sleep six" });
  at(2).does("Weather", { use: "get_weather", on: "the lake" });
  at(4).says("Cabins", "Two of the five are taken already.");
  at(5).finishes("Weather", "The second weekend is drier.");
  at(6).does("Cabins", { use: "browser", on: "A cabin's calendar" });
  return cabin.id;
}

/** A team that begins now, for as long as somebody watches. */
export async function teamNow(world: ChatWorld, task?: string): Promise<void> {
  const jobs = new JobStore(world.deps.agents);
  const about = { title: "The roof on Sunday instead", outcome: "Whether Sunday is better", task };
  const job = new DemoJob(world, jobs, about, ROOF);
  await Bun.sleep(3_000);
  job.now().does("Forecast", { use: "web_search", on: "Sunday hourly forecast" });
  job.is("Forecast", "Comparing three forecasts").is("Prices", "Asking three stores");
  await Bun.sleep(9_000);
  job.now().found("Forecast", "Sunday is dry all day.", HOURLY, "Hourly forecast");
  await Bun.sleep(4_000);
  job.now().says("Prices", "They are open on Sunday from 8.");
  await Bun.sleep(3_000);
  job.now().finishes("Forecast", "Dry all day, and cooler than Saturday.");
  await Bun.sleep(5_000);
  const asked = job.now().asks("Plan", "Is an early start all right?", "Starting at 8.");
  await Bun.sleep(6_000);
  job.now().tells("Plan", "Not before 9, the neighbors are asleep.", asked);
  await Bun.sleep(5_000);
  job.now().finishes("Prices", "Three bundles from one lot, $107.10.");
  await Bun.sleep(5_000);
  job.now().finishes("Plan", PLAN_RESULT);
}

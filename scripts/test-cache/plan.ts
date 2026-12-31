/**
 * Which test files have to run, and where. The one that decides runs before the
 * tests and the one that keeps what they found runs after:
 *
 *   bun scripts/test-cache/plan.ts choose --known=<folder> --out=<folder> [--all]
 *   bun scripts/test-cache/plan.ts keep --plan=<folder> --ran=<folder> --out=<file> [--steady]
 *
 * How it knows is in docs/development.md, "Which tests run".
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type Now,
  type TestRecord,
  holds,
  markSteady,
  merged,
  msOf,
  pack,
  split,
  unpack,
} from "./record.ts";
import { setup, testFiles, treeAt } from "./tree.ts";

export type Plan = {
  /** The test files for each machine. */
  machines: string[][];
  /** Those a change touched, to be run with their processes stopped at random. */
  steady: string[];
  /** Those that passed with everything they read as it is now. */
  held: string[];
  ms: Record<string, number>;
};

/** Less than this is done by one machine sooner than a second one starts. */
const ONE_MACHINE_MS = 60_000;

export function choose(record: TestRecord, touched: string[], now: Now, all = false): Plan {
  const tests = testFiles(now.tree);
  const held = tests.filter((t) => holds(record[t], now));
  const skip = new Set(all ? [] : held);
  const run = tests.filter((t) => !skip.has(t));
  const ms = (t: string) => msOf(record, t);
  const total = run.reduce((sum, t) => sum + ms(t), 0);
  return {
    machines: split(run, total > ONE_MACHINE_MS ? 2 : 1, ms),
    steady: touched.filter((t) => tests.includes(t) && !holds(record[t], now, "steady")),
    held,
    ms: Object.fromEntries(tests.map((t) => [t, ms(t)])),
  };
}

/** Test files that were to run and that nothing says anything of. */
export const unheard = (plan: Plan, ran: TestRecord) =>
  plan.machines.flat().filter((t) => !(t in ran));

const recordsIn = (folder: string): TestRecord[] =>
  existsSync(folder)
    ? readdirSync(folder, { recursive: true })
        .map((name) => join(folder, String(name)))
        .filter((path) => path.endsWith(".json"))
        .map((path) => unpack(readFileSync(path, "utf8")))
    : [];

function main(): number {
  const root = join(import.meta.dir, "..", "..");
  const given = (name: string) => process.argv.includes(`--${name}`);
  const flag = (name: string) => {
    const at = process.argv.find((a) => a.startsWith(`--${name}=`));
    if (!at) throw new Error(`--${name}= is missing`);
    return at.slice(name.length + 3);
  };
  const tree = treeAt(root);
  const now: Now = { tree, setup: setup(root, tree), at: Date.now() };

  if (process.argv[2] === "choose") {
    const record = merged(recordsIn(flag("known")), now.at);
    // A pull request is checked out as its merge, whose first parent is main.
    const diff = spawnSync("git", ["diff", "--name-only", "--diff-filter=AMR", "HEAD^1", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    });
    if (!given("all") && diff.status !== 0) throw new Error(`git diff: ${diff.stderr}`);
    const touched = given("all") ? [] : diff.stdout.split("\n").filter(Boolean);
    const plan = choose(record, touched, now, given("all"));
    const out = flag("out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "plan.json"), JSON.stringify(plan));
    writeFileSync(join(out, "record.json"), pack(record));
    const run = plan.machines.flat();
    const sum = (list: string[]) => Math.round(list.reduce((s, t) => s + plan.ms[t]!, 0) / 1000);
    const everything = testFiles(tree);
    const why = (t: string) => {
      const { at, doubt, why: said } = record[t] ?? {};
      return said && doubt === at ? ` (last time: ${said})` : "";
    };
    const text = [
      `${run.length} of ${everything.length} test files to run: ${sum(run)} of ${sum(everything)} s of tests, on ${plan.machines.length} machine(s).`,
      `${plan.steady.length} changed test files to run on a machine that stops.`,
      ...run.map((t) => `  ${t}${why(t)}`),
    ];
    console.log(text.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text.slice(0, 2).join("\n\n")}\n`);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `machines=${JSON.stringify(plan.machines.map((_, i) => i + 1))}\nsteady=${plan.steady.length}\n`,
      );
    return 0;
  }

  if (process.argv[2] === "keep") {
    const plan = JSON.parse(readFileSync(join(flag("plan"), "plan.json"), "utf8")) as Plan;
    const ran = recordsIn(flag("ran"));
    const known = unpack(readFileSync(join(flag("plan"), "record.json"), "utf8"));
    const record = merged([known, ...ran], now.at);
    if (given("steady")) markSteady(record, plan.steady, now);
    const out = flag("out");
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, pack(record));
    const missing = unheard(plan, Object.assign({}, ...ran));
    for (const test of missing) console.log(`::error::${test} was to run, and no machine ran it.`);
    return missing.length > 0 ? 1 : 0;
  }
  throw new Error("choose or keep?");
}

if (import.meta.main) process.exit(main());

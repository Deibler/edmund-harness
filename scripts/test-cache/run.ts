/**
 * Runs test files and writes down which passed and what each of them read.
 *
 *   bun scripts/test-cache/run.ts --plan=<plan.json> --machine=1 --out=<file>
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plan } from "./plan.ts";
import { readsIn } from "./reads.ts";
import { type Now, type TestRecord, entryOf, pack } from "./record.ts";
import { setup, treeAt } from "./tree.ts";

/**
 * The files Bun's report says passed: named in it, with nothing failed. One that
 * could not be loaded is not named at all, and one whose process died is named
 * with a failure.
 */
export function passedIn(report: string): Set<string> {
  const suites = report.matchAll(/^ {2}<testsuite name="[^"]*" file="([^"]+)"[^>]*>/gm);
  return new Set([...suites].filter(([tag]) => / failures="0"/.test(tag)).map(([, file]) => file!));
}

export function run(
  root: string,
  tests: string[],
  ms: Record<string, number>,
  output: "inherit" | "ignore" = "inherit",
) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "test-cache-")));
  try {
    const library = join(scratch, "reads.dylib");
    const source = join(import.meta.dir, "reads.c");
    const built = spawnSync("clang", ["-O2", "-dynamiclib", "-o", library, source], {
      stdio: "inherit",
    });
    if (built.status !== 0) throw new Error("reads.c did not compile");
    const logs = join(scratch, "logs");
    mkdirSync(logs);
    const report = join(scratch, "report.xml");
    const timings = join(scratch, "timings.json");
    writeFileSync(timings, JSON.stringify({ version: 1, files: ms }));

    const tree = treeAt(root);
    const now: Now = { tree, setup: setup(root, tree), at: Date.now() };
    const { status } = spawnSync(
      process.execPath,
      [
        "test",
        "--parallel",
        "--reporter=junit",
        `--reporter-outfile=${report}`,
        `--timings=${timings}`,
        "--update-timings",
        ...tests.map((t) => `./${t}`),
      ],
      {
        cwd: root,
        stdio: output,
        env: {
          ...process.env,
          DYLD_INSERT_LIBRARIES: library,
          EDMUND_READS: logs,
          EDMUND_READS_ROOT: root,
          // A worker keeps what it has loaded for its next test, which then
          // reads less than it uses.
          BUN_FEATURE_FLAG_DISABLE_ISOLATION_SOURCE_CACHE: "1",
        },
      },
    );

    const passed = existsSync(report) ? passedIn(readFileSync(report, "utf8")) : new Set<string>();
    const took = JSON.parse(readFileSync(timings, "utf8")).files as Record<string, number>;
    const changed = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
    // What they passed with is then not what git says is here.
    const clean = changed.status === 0 && changed.stdout === "";
    if (!clean) console.log(`Nothing is kept of this run: the checkout has changes.`);
    // Every one passed and yet it failed: what failed is not said.
    const unsaid = status !== 0 && tests.every((t) => passed.has(t));
    const reads = readsIn(logs, root, tree);
    const record: TestRecord = {};
    for (const test of tests)
      record[test] = entryOf(
        {
          ms: took[test] ?? 0,
          passed: passed.has(test) && clean && !unsaid,
          reads: reads.get(test),
        },
        now,
      );
    return { status: status ?? 1, record, passed };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const flag = (name: string) => {
    const given = process.argv.find((a) => a.startsWith(`--${name}=`));
    if (!given) throw new Error(`--${name}= is missing`);
    return given.slice(name.length + 3);
  };
  const plan = JSON.parse(readFileSync(flag("plan"), "utf8")) as Plan;
  const tests = plan.machines[Number(flag("machine")) - 1] ?? [];
  const root = realpathSync(join(import.meta.dir, "..", ".."));
  const { status, record, passed } = run(root, tests, plan.ms);
  writeFileSync(flag("out"), pack(record));
  const always = Object.values(record).filter((e) => e.why && e.why !== "failed").length;
  console.log(`${tests.length} test files, ${always} of them to be run every time.`);
  for (const test of tests)
    if (!passed.has(test) && plan.held.includes(test))
      console.log(
        `::warning::${test} failed, and nothing it is known to read has changed since it passed. It is not steady, or it reads something that scripts/test-cache does not see.`,
      );
  process.exit(status);
}

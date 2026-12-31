/**
 * scripts/test-cache: a test is left out only when nothing it read has changed.
 *
 * The first half runs a small project under the recorder, with a test for each
 * way there is of coming by a file, and changes one thing at a time. The rest
 * is what is done with what was recorded.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { choose, unheard } from "../scripts/test-cache/plan.ts";
import type { Reads } from "../scripts/test-cache/reads.ts";
import {
  type Now,
  type TestRecord,
  entryOf,
  holds,
  markSteady,
  merged,
  pack,
  split,
  unpack,
} from "../scripts/test-cache/record.ts";
import { passedIn, run } from "../scripts/test-cache/run.ts";
import { type Tree, setup, testFiles, treeAt } from "../scripts/test-cache/tree.ts";

const HEAD = `import { expect, test } from "bun:test";\nimport { join } from "node:path";\nconst at = (p: string) => join(import.meta.dir, "..", p);\n`;
const FILES: Record<string, string> = {
  "bunfig.toml": `[test]\npreload = ["./tests/_reads.ts"]\n`,
  "package.json": "{}",
  "tsconfig.json": "{}",
  "tests/_reads.ts": readFileSync(join(import.meta.dir, "_reads.ts"), "utf8"),
  "src/deep.ts": "export const deep = 1;",
  "src/used.ts": `export { deep } from "./deep.ts";`,
  "src/child.ts": `import { deep } from "./deep-child.ts";\nconsole.log(deep);`,
  "src/deep-child.ts": "export const deep = 1;",
  "src/unused.ts": "export const nobody = 1;",
  "skills/a/SKILL.md": "a",
  "notes/words.txt": "words",
  "bin/tool.sh": "#!/bin/sh\necho tool\n",
  "bin/odd.sh": "perl -e 'print 1'\n",
  "tests/imports.test.ts": `${HEAD}import { deep } from "../src/used.ts";\ntest("t", () => expect(deep).toBe(1));`,
  // The path is put together as it runs, so that no reading of the source finds it.
  "tests/put-together.test.ts": `${HEAD}test("t", async () => { const p = ["notes", "words"].join("/"); expect(await Bun.file(at(p + ".txt")).exists()).toBe(true); await Bun.file(at(p + ".txt")).text(); });`,
  "tests/starts.test.ts": `${HEAD}test("t", () => { const name = "chi" + "ld"; expect(Bun.spawnSync([process.execPath, at("src/" + name + ".ts")], { env: {} }).stdout.toString()).toBe("1\\n"); });`,
  "tests/shell.test.ts": `${HEAD}test("t", () => { expect(Bun.spawnSync(["/bin/sh", at("bin/tool.sh")]).stdout.toString()).toBe("tool\\n"); });`,
  "tests/lists.test.ts": `${HEAD}import { readdirSync } from "node:fs";\ntest("t", () => expect(readdirSync(at("skills")).length).toBeGreaterThan(0));`,
  "tests/looks.test.ts": `${HEAD}import { existsSync } from "node:fs";\ntest("t", () => { existsSync(at("notes/later.txt")); });`,
  "tests/blind.test.ts": `${HEAD}test("t", () => { Bun.spawnSync(["/bin/sh", at("bin/odd.sh")]); });`,
  // A part with packages of its own, and one that no test has to do with.
  "site/package.json": "{}",
  "site/bun.lock": "1",
  "site/view.ts": `export { name } from "pack";`,
  "tests/packages.test.ts": `${HEAD}import { name } from "../site/view.ts";\ntest("t", () => expect(name).toBe("pack"));`,
  "admin/package.json": "{}",
  "admin/bun.lock": "1",
  "admin/tsconfig.json": "{}",
  ".gitignore": "node_modules\n/settings.toml\n",
  "settings.example.toml": "a = 1",
  "tests/copied.test.ts": `${HEAD}test("t", async () => { expect(await Bun.file(at("settings.toml")).text()).toBe("a = 1"); });`,
  "tests/fails.test.ts": `${HEAD}test("t", () => expect(1).toBe(2));`,
};

describe("a project under the recorder", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "test-cache-project-")));
  let record: TestRecord;
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) => {
    const { status, stderr } = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (status !== 0) throw new Error(stderr);
  };
  const now = (): Now => {
    git("add", "-A");
    const tree = treeAt(root);
    return { tree, setup: setup(root, tree), at: Date.now() + 1 };
  };
  const toRun = () => choose(record, [], now()).machines.flat().sort();
  /** What has to run again once these are written, or gone when null. */
  const runsFor = (change: Record<string, string | null>) => {
    for (const [path, text] of Object.entries(change))
      if (text === null) rmSync(join(root, path));
      else write(path, text);
    try {
      return toRun().filter((t) => !every.includes(t));
    } finally {
      for (const path of Object.keys(change))
        if (path in FILES) write(path, FILES[path]!);
        else rmSync(join(root, path));
    }
  };
  /** One that starts what cannot be followed, and one that failed. */
  const every = ["tests/blind.test.ts", "tests/fails.test.ts"];

  beforeAll(() => {
    for (const [path, text] of Object.entries(FILES)) write(path, text);
    // Made ready before the tests and not in the repository, as CI does it.
    write("settings.toml", FILES["settings.example.toml"]!);
    write("site/node_modules/pack/package.json", `{"name":"pack","main":"index.js"}`);
    write("site/node_modules/pack/index.js", `export const name = "pack";`);
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "t");
    const ran = run(root, testFiles(treeAt(root)), {}, "ignore");
    expect(ran.status).toBe(1);
    record = ran.record;
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("with nothing changed, only what failed or cannot be followed runs again", () => {
    expect(toRun()).toEqual(every);
    expect(record["tests/blind.test.ts"]?.why).toBe("has sh start perl");
    expect(record["tests/fails.test.ts"]?.why).toBe("failed");
  });

  test("a file no test comes by runs none", () => {
    expect(runsFor({ "src/unused.ts": "export const nobody = 2;" })).toEqual([]);
  });

  test.each([
    ["what an import imports", "src/deep.ts", "tests/imports.test.ts"],
    ["a path put together as it runs", "notes/words.txt", "tests/put-together.test.ts"],
    ["what a process it starts imports", "src/deep-child.ts", "tests/starts.test.ts"],
    ["a script it hands to the shell", "bin/tool.sh", "tests/shell.test.ts"],
    ["the packages of the part it loads", "site/bun.lock", "tests/packages.test.ts"],
    ["what a file it reads is a copy of", "settings.example.toml", "tests/copied.test.ts"],
    ["the test itself", "tests/looks.test.ts", "tests/looks.test.ts"],
  ])("%s", (_what, path, expected) => {
    expect(runsFor({ [path]: `${FILES[path]}\n` })).toEqual([expected]);
    if (expected !== path) expect(runsFor({ [path]: null })).toContain(expected);
  });

  test("a file that was looked for and is there now", () => {
    expect(runsFor({ "notes/later.txt": "" })).toEqual(["tests/looks.test.ts"]);
  });

  test("a new name in a folder it lists, and not a change to what is in it", () => {
    expect(runsFor({ "skills/b/SKILL.md": "b" })).toEqual(["tests/lists.test.ts"]);
    expect(runsFor({ "skills/a/SKILL.md": "other" })).toEqual([]);
  });

  test("a part that no test has to do with runs none, whether it was there or is new", () => {
    expect(runsFor({ "admin/bun.lock": "2", "admin/package.json": `{"name":"admin"}` })).toEqual(
      [],
    );
    const service = { "service/package.json": "{}", "service/bun.lock": "1" };
    expect(runsFor({ ...service, "service/src/main.ts": "export {};" })).toEqual([]);
  });

  test("a test file of a new part is found where it is", () => {
    expect(runsFor({ "service/checks/new.test.ts": "" })).toEqual(["service/checks/new.test.ts"]);
  });

  test("settings of a folder are read by all that is loaded from it, and by nothing else", () => {
    const loadsFromSite = ["tests/packages.test.ts"];
    expect(runsFor({ "site/tsconfig.json": "{}" })).toEqual(loadsFromSite);
  });

  test("how the runner is set up runs all of them", () => {
    const all = testFiles(treeAt(root)).filter((t) => !every.includes(t));
    for (const path of ["bunfig.toml", "package.json", "tsconfig.json", "tests/_reads.ts"])
      expect(runsFor({ [path]: `${FILES[path] ?? ""}\n` })).toEqual(all);
  });
});

describe("what is kept", () => {
  const DAY = 24 * 60 * 60_000;
  const at = 100 * DAY;
  const tree = (files: Record<string, string>): Tree => ({
    state: (p) => files[p] ?? "none",
    listing: () => "",
    isFolder: () => false,
    holding: () => [],
    files: Object.keys(files),
  });
  const T = "tests/a.test.ts";
  const reads = (...files: string[]): Reads => ({ files: new Set(files), folders: new Set() });
  const when = (files: Record<string, string>, at: number): Now => ({
    tree: tree(files),
    setup: "s",
    at,
  });
  const pass = (files: Record<string, string>, at: number): TestRecord => ({
    [T]: entryOf({ ms: 5, passed: true, reads: reads(...Object.keys(files)) }, when(files, at)),
  });
  const fail = (at: number): TestRecord => ({
    [T]: entryOf({ ms: 5, passed: false, reads: reads("a") }, when({}, at)),
  });

  test("a change taken back is one that passed before", () => {
    const record = merged([pass({ a: "1" }, at), pass({ a: "2" }, at + 1)], at + 2);
    expect(holds(record[T], when({ a: "1" }, at + 2))).toBe(true);
    expect(holds(record[T], when({ a: "2" }, at + 2))).toBe(true);
    expect(holds(record[T], when({ a: "3" }, at + 2))).toBe(false);
  });

  test("what passed before it failed is not believed any more, in either order", () => {
    for (const records of [
      [pass({ a: "1" }, at), fail(at + 1)],
      [fail(at + 1), pass({ a: "1" }, at)],
    ])
      expect(holds(merged(records, at + 2)[T], when({ a: "1" }, at + 2))).toBe(false);
    const again = merged([fail(at + 1), pass({ a: "1" }, at + 2)], at + 3);
    expect(holds(again[T], when({ a: "1" }, at + 3))).toBe(true);
  });

  test("a pass is good for a week", () => {
    const record = pass({ a: "1" }, at);
    expect(holds(record[T], when({ a: "1" }, at + 6 * DAY))).toBe(true);
    expect(holds(record[T], when({ a: "1" }, at + 8 * DAY))).toBe(false);
  });

  test("another setup is another thing", () => {
    const record = pass({ a: "1" }, at);
    expect(holds(record[T], { ...when({ a: "1" }, at + 1), setup: "other" })).toBe(false);
  });

  test("steady is said of what it read then, and is lost with a change", () => {
    const record = pass({ a: "1" }, at);
    expect(holds(record[T], when({ a: "1" }, at + 1), "steady")).toBe(false);
    markSteady(record, [T], when({ a: "1" }, at + 1));
    expect(holds(record[T], when({ a: "1" }, at + 2), "steady")).toBe(true);
    expect(holds(record[T], when({ a: "2" }, at + 2), "steady")).toBe(false);
  });

  test("survives being written down, and a file that is not ours says nothing", () => {
    const record = pass({ a: "1", b: "2" }, at);
    expect(unpack(pack(record))).toEqual(record);
    for (const text of [
      "",
      "{}",
      "null",
      `{"version":1,"paths":[],"tests":{"t":{"looks":[{"files":[3],"folders":[]}]}}}`,
    ])
      expect(unpack(text)).toEqual({});
  });

  test("on main all of them run", () => {
    const files = { [T]: "1" };
    const plan = choose(pass(files, at), [T], when(files, at + 1), true);
    expect(plan.machines).toEqual([[T]]);
    expect(plan.held).toEqual([T]);
    expect(choose(pass(files, at), [T], when(files, at + 1)).machines).toEqual([]);
  });

  test("a machine that ran less than it was given is found out", () => {
    const plan = choose({}, [], when({ [T]: "1", "tests/b.test.ts": "1" }, at));
    expect(unheard(plan, pass({}, at))).toEqual(["tests/b.test.ts"]);
  });

  test("two machines get the same work, each test once", () => {
    const ms: Record<string, number> = { a: 50, b: 40, c: 30, d: 20, e: 10 };
    expect(split(Object.keys(ms), 2, (t) => ms[t]!)).toEqual([
      ["a", "d", "e"],
      ["b", "c"],
    ]);
  });
});

test("only a file named in the report with nothing failed has passed", () => {
  const report = `<testsuites failures="1">
  <testsuite name="tests/a.test.ts" file="tests/a.test.ts" tests="2" failures="0" skipped="1">
    <testsuite name="inner" file="tests/a.test.ts" failures="0">
  <testsuite name="tests/b.test.ts" file="tests/b.test.ts" tests="2" failures="1" skipped="0">
    <testsuite name="inner" file="tests/b.test.ts" failures="0">`;
  expect([...passedIn(report)]).toEqual(["tests/a.test.ts"]);
});

describe("the last job of the workflow", () => {
  const workflow = Bun.YAML.parse(
    readFileSync(join(import.meta.dir, "..", ".github/workflows/ci.yml"), "utf8"),
  ) as { jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }> };
  const verdict = workflow.jobs.checks!.steps.find((s) => s.name === "Every check passed")!.run!;
  const fine = {
    PLAN: "success",
    MACHINES: "[1,2]",
    TESTS: "success",
    TO_STOP: "3",
    STEADY: "success",
    STATIC: "success",
    FRONTENDS: "success",
  };
  const passes = (over: Partial<typeof fine>) =>
    // As the runner runs it: the first line that fails ends it.
    spawnSync("bash", ["-e", "-c", verdict], { env: { ...process.env, ...fine, ...over } })
      .status === 0;

  test("lets through what passed, and what there was no need to run", () => {
    expect(passes({})).toBe(true);
    expect(passes({ TESTS: "skipped", MACHINES: "[]" })).toBe(true);
    expect(passes({ STEADY: "skipped", TO_STOP: "0" })).toBe(true);
  });

  test.each([
    [{ TESTS: "failure" }],
    [{ TESTS: "cancelled" }],
    [{ TESTS: "skipped" }],
    [{ STEADY: "failure" }],
    [{ STEADY: "skipped" }],
    [{ STATIC: "failure" }],
    [{ FRONTENDS: "failure" }],
    // Nothing was chosen, so nothing ran, and nothing is known.
    [{ PLAN: "failure", TESTS: "skipped", STEADY: "skipped", MACHINES: "", TO_STOP: "" }],
  ])("stops %p", (over) => {
    expect(passes(over)).toBe(false);
  });
});

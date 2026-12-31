/**
 * What a test may not do, because it makes it fail in somebody else's change.
 *
 * In December 2026, 15 of 74 runs in CI failed, and hardly a test failed twice.
 * They counted on the machine being quick. CI's machines stop for a second and
 * go on, and by then "150 ms into the sentence" is after the end of it.
 *
 * `bun run test:stalls <file>` stops a test that way on purpose, and CI does it
 * to every test file a pull request adds or changes. This holds the forms that
 * can be seen by reading.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const root = join(import.meta.dir, "..");
const DEFAULT_LIMIT_MS = 180_000;

const files = [
  ...new Glob("tests/**/*.ts").scanSync(root),
  ...new Glob("integrations/*/test/**/*.ts").scanSync(root),
].filter((f) => !f.startsWith("tests/helpers/") && f !== "tests/steady-tests.test.ts");

/** What a file does that it may not, by line. */
function faultsIn(source: string): { fault: "wait" | "limit" | "timed" | "port"; line: number }[] {
  const lineAt = (index: number) => source.slice(0, index).split("\n").length;
  const every = (what: RegExp) => [...source.matchAll(what)];
  const names = "(?:until|waitFor|waitUntil|eventually)";
  // A wait of its own, where helpers/wait.ts has the one with a long limit.
  const waits = [
    ...every(new RegExp(`\\bfunction ${names}\\b`, "g")),
    ...every(new RegExp(`\\b(?:const|let) ${names} = (?:async )?(?:\\(|function\\b|\\w+ =>)`, "g")),
  ].map((m) => ({ fault: "wait" as const, line: lineAt(m.index) }));

  // `}, 5_000);` or the number on a line of its own, closing what a line of
  // the same indent opened with `test(`. The formatter allows no other form.
  const lines = source.split("\n");
  const limits = every(/\n( *)(?:\}\)*, | {2})([\d_]+)(?:\);|,\n\1\);)/g).flatMap((m) => {
    const line = lineAt(m.index + 1);
    const opened = lines.slice(0, line - 1).findLast((l) => new RegExp(`^${m[1]}\\w`).test(l));
    const short = Number(m[2]!.replaceAll("_", "")) < DEFAULT_LIMIT_MS;
    return short && /^ *(test|it)\b/.test(opened ?? "") ? [{ fault: "limit" as const, line }] : [];
  });

  // In a file on real time.
  const timed = /from "[./]+(?:tests\/)?helpers\/clock\.ts"/.test(source)
    ? []
    : every(/expect\(\s*(?:Date|performance)\.now\(\) - \w+,?\s*\)\s*\.toBeLess/g).map((m) => ({
        fault: "timed" as const,
        line: lineAt(m.index),
      }));

  // A server on every address: another test's on 127.0.0.1 can be given the same
  // port, and then answers for it.
  const ports = every(/Bun\.serve(?:<\w+>)?\(\{(?:(?!hostname|unix:|fetch)[\s\S])*fetch/g).map(
    (m) => ({
      fault: "port" as const,
      line: lineAt(m.index),
    }),
  );
  return [...waits, ...limits, ...timed, ...ports];
}

const faults = files.flatMap((name) =>
  faultsIn(readFileSync(join(root, name), "utf8")).map((f) => ({ ...f, at: `${name}:${f.line}` })),
);
const of = (fault: string) => faults.filter((f) => f.fault === fault).map((f) => f.at);

test("the test files are read, and what this looks for is known when seen", () => {
  expect(files.length).toBeGreaterThan(500);
  const bad = `const until = async (is) => {};
  test("a", async () => {
    setTimeout(() => {}, 5);
  }, 5_000);
  test.skipIf(slow)(
    "b",
    async () => {},
    20_000,
  );
  test("c", async () => {
    expect(performance.now() - from).toBeLessThan(100);
  }, 200_000);
  Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  Bun.serve({ port: 0, fetch });`;
  expect(faultsIn(bad)).toEqual([
    { fault: "wait", line: 1 },
    { fault: "limit", line: 4 },
    { fault: "limit", line: 8 },
    { fault: "timed", line: 11 },
    { fault: "port", line: 14 },
  ]);
});

test("waiting for something is done with `until` from helpers/wait.ts, which has one long limit", () => {
  expect(of("wait")).toEqual([]);
});

test("no test gives itself less time than they all have", () => {
  expect(of("limit")).toEqual([]);
});

// On a clock of the test's own (helpers/clock.ts) it is exact, and work is
// measured in processor time (helpers/speed.ts).
test("how long something took on a real clock is not held to a limit", () => {
  expect(of("timed")).toEqual([]);
});

test("a test's server is on 127.0.0.1, where no other can be given its port", () => {
  expect(of("port")).toEqual([]);
});

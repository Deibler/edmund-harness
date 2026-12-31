/**
 * Run tests the way a busy machine does: `bun run test:stalls [files…]`.
 *
 * A shared CI runner stops a process for a second and then lets it go on, and
 * everything it was waiting for comes due at once. A test that assumes
 * otherwise passes a hundred times and then fails in a change that never
 * touched it. This stops the test processes, and whatever they start, at
 * random moments, so such a test fails here first.
 *
 *   --rounds=3        how many times to run it all (default 1)
 *   --seed=7          the first round's seed; each round adds one
 *   --share=0.35      how much of the time a process is held
 *   --workers=6       how many files side by side
 *   --timings=<file>  the files' last times, to start with the slowest
 */
import { spawn, spawnSync } from "node:child_process";

const flag = (name: string, fallback: number) => {
  const given = process.argv.find((a) => a.startsWith(`--${name}=`));
  return given ? Number(given.slice(name.length + 3)) : fallback;
};
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const rounds = flag("rounds", 1);
const timings = process.argv.filter((a) => a.startsWith("--timings="));
const share = flag("share", 0.35);
const firstSeed = flag("seed", Math.floor(Math.random() * 1e6));

/** Small and seeded, so that a round can be asked for again. */
function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Every process below `root`, from one look at the process table. */
function below(root: number): number[] {
  const table = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).stdout ?? "";
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [, pid, ppid, comm] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    if (!pid || comm?.endsWith("ps")) continue;
    children.set(Number(ppid), [...(children.get(Number(ppid)) ?? []), Number(pid)]);
  }
  const found: number[] = [];
  for (const next = [root]; next.length > 0; ) {
    const under = children.get(next.pop()!) ?? [];
    found.push(...under);
    next.push(...under);
  }
  return found;
}

const held = new Map<number, number>();
const signal = (pid: number, name: "SIGSTOP" | "SIGCONT" | "SIGKILL") => {
  try {
    process.kill(pid, name);
  } catch {
    // It has ended.
  }
};
const letAllGo = () => {
  for (const pid of held.keys()) signal(pid, "SIGCONT");
  held.clear();
};
let tests = 0;
process.on("exit", () => {
  letAllGo();
  // Interrupted: they are in a session of their own and would go on.
  if (tests) signal(-tests, "SIGKILL");
});
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => process.exit(130));

let failed = 0;
for (let round = 0; round < rounds; round++) {
  const seed = firstSeed + round;
  const random = randomFrom(seed);
  const began = Date.now();
  // In a session of their own. In CI's, the three files that leave a process
  // behind lost their worker to a SIGHUP in 6 of 9 runs. The system sends one to
  // a group it takes for abandoned when a member of it is stopped.
  const run = spawn(
    process.execPath,
    [
      "test",
      `--parallel=${flag("workers", 6)}`,
      "--only-failures",
      ...timings,
      ...(files.length > 0 ? files : ["./tests/", "./integrations/"]),
    ],
    {
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, EDMUND_TEST_STALLS: "1" },
      detached: true,
    },
  );
  tests = run.pid!;
  let code: number | null = null;
  let over = false;
  run.on("exit", (exited) => {
    code = exited;
    over = true;
    tests = 0;
  });
  let known: number[] = [];
  let looked = 0;
  while (!over) {
    const now = Date.now();
    for (const [pid, until] of held) {
      if (now < until) continue;
      signal(pid, "SIGCONT");
      held.delete(pid);
    }
    if (now - looked > 250) {
      known = below(run.pid!);
      looked = now;
    }
    // Held for 0.65 s on average, looked at every 0.02 s.
    for (const pid of known) {
      if (held.has(pid) || random() > (share / (1 - share)) * (0.02 / 0.65)) continue;
      held.set(pid, now + 100 + random() * 1_100);
      signal(pid, "SIGSTOP");
    }
    await Bun.sleep(20);
  }
  letAllGo();
  if (code !== 0) failed++;
  console.log(
    `round ${round + 1}/${rounds} seed=${seed}: ${code === 0 ? "passed" : "FAILED"} in ${Math.round((Date.now() - began) / 1000)} s`,
  );
}
process.exit(failed > 0 ? 1 : 0);

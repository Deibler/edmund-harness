/** Replay the quick voice against the durable store, with a silent clock. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuickToolHandlers, ToolReply } from "../integrations/mirror/src/quick-tools.ts";
import { QuickLayer } from "../integrations/mirror/src/quick.ts";
import { MirrorStore } from "../integrations/mirror/src/store.ts";
import type { Config } from "../src/config/config.ts";

const MIN = 60_000;
type Call = (tools: QuickToolHandlers) => ToolReply;
const set =
  (minutes: number): Call =>
  (tools) =>
    tools.timer({ action: "start", minutes });
const timer =
  (action: "clear" | "show" | "restore", id: string, by?: "choice" | "all"): Call =>
  (tools) =>
    tools.timer({ action, id, by });

let dir: string;
let store: MirrorStore;
let quick: QuickLayer;
let calls: Call[];
let results: string[];
let spoken: string;
let guess: string;
let rings: string[];
let playing: Promise<boolean> | null;
let settled: () => void;

function open() {
  store = new MirrorStore(dir);
  quick = new QuickLayer({
    config: { paths: { data_dir: dir } } as Config,
    store,
    model: {
      async ask(_, write, tool) {
        write(guess);
        for (const call of calls) {
          tool?.();
          results.push(call(quick.tools()).text);
          write("I started over.");
        }
        return guess;
      },
      close() {},
      stop() {},
      reset() {},
    },
    host: {
      onTurnStarted() {},
      onModelTextDelta(_, delta) {
        spoken += delta;
      },
      onModelPhase() {},
      promiseKept() {},
      async deliver() {},
      async onTurnSettled() {
        settled();
      },
      idle: () => true,
      announce: async (line) => {
        rings.push(line);
        return playing ?? true;
      },
      sentAway: () => false,
    },
    handOver() {},
  });
}

function close() {
  quick.close();
  store.close();
}

beforeEach(() => {
  jest.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), "mirror-timers-"));
  rings = [];
  playing = null;
  guess = "I'll stop everything.";
  open();
});
afterEach(() => {
  close();
  jest.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function ask(words: string, ...actions: Call[]) {
  calls = actions;
  results = [];
  spoken = "";
  await new Promise<void>((resolve) => {
    settled = resolve;
    quick.ask(words, "turn");
  });
  return spoken;
}

const cards = () => store.listContent().filter((c) => c.component === "timer");
const ids = () => cards().map((c) => c.id);
const start = (minutes: number) => ask(`Set a ${minutes} minute timer`, set(minutes));
const advance = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await Promise.resolve();
};

test("the old alarm makes room and a retry never touches the live timer", async () => {
  await start(3);
  expect(results[0]).toContain("t1: 3 minutes, running, 3 minutes left");
  await advance(3 * MIN);
  expect(rings).toEqual(["3 minutes are up."]);
  expect(cards()[0]?.props).toMatchObject({ heard: true });
  expect(quick.message("Repeat please")).toContain("Last alarm heard: 3 minutes are up.");
  expect(await ask("What did you say?")).toBe("3 minutes are up.");
  await start(5);
  const five = cards().find((c) => c.props.label === "5 minutes")!;
  await advance(MIN + 12_000);
  const notes = quick.message("Time check");
  const running = "t2: 5 minutes, running, 3 minutes 48 seconds left";
  expect(notes).toContain("t1: 3 minutes, finished 1 minute 12 seconds ago, 0 seconds left");
  expect(notes).toContain(running);
  expect(
    await ask(
      "Dismiss the earlier timer and make the five minute one bigger",
      timer("clear", "t1"),
      timer("clear", "t1"),
      timer("show", "t2"),
    ),
  ).toContain("finished 3-minute timer");
  expect(ids()).toEqual([five.id]);
  expect(cards()[0]?.priority).toBe(81);
  expect(results).toHaveLength(3);
  for (const result of results) {
    expect(result).toContain(running);
    expect(result).not.toContain("t1: 3 minutes");
  }
  expect(results[1]).toContain("No change");
  guess = "It disappeared while I was redrawing it. ".repeat(8);
  for (const words of [
    "Where did my timer go?",
    "Bring it back please",
    "Please don't start that timer over",
  ]) {
    expect(await ask(words, timer("show", "t2"))).toBe("3 minutes 48 seconds left.");
    expect(results[0]).toContain(running);
  }
  expect(ids()).toEqual([five.id]);
  expect(cards()[0]?.props).toEqual(five.props);
  await advance(228_000);
  expect(rings).toEqual(["3 minutes are up.", "5 minutes are up."]);
});

test("a wrong pick is named and undo survives restart at the same deadline", async () => {
  await start(3);
  await advance(3 * MIN);
  await start(5);
  const five = cards().find((c) => c.props.label === "5 minutes")!;
  await advance(72_000);
  close();
  open();
  expect(await ask("Cancel the timer", timer("clear", "t2"))).toBe(
    "Cleared the running 5-minute timer.",
  );
  expect(results[0]).toContain("t1: 3 minutes, finished");
  expect(results[0]).toContain(
    "t2: 5 minutes, removed, can restore with 3 minutes 48 seconds left",
  );
  await advance(30_000);
  close();
  open();
  expect(quick.message("Undo")).toContain("t2: 5 minutes, removed");
  expect(await ask("Bring it back", timer("restore", "t2"))).toBe(
    "It's back with 3 minutes 18 seconds left.",
  );
  expect(cards().find((c) => c.id === five.id)?.props).toEqual(five.props);
  expect(results[0]).toContain("t2: 5 minutes, running, 3 minutes 18 seconds left");
  await advance(198_000);
  expect(rings).toEqual(["3 minutes are up.", "5 minutes are up."]);
});

test("equal lengths keep distinct ids across a restart and a clear takes exactly one", async () => {
  for (let i = 0; i < 3; i++) {
    await start(5);
    await advance(1000);
  }
  close();
  open();
  const notes = quick.message("Remove one of them");
  expect(notes).toContain("t1: 5 minutes, running, 4 minutes 57 seconds left");
  expect(notes).toContain("t2: 5 minutes, running, 4 minutes 58 seconds left");
  expect(notes).toContain("t3: 5 minutes, running, 4 minutes 59 seconds left");
  expect(notes).toContain("ask which one first");
  expect(
    await ask("Remove one of them", timer("clear", "t2"), timer("clear", "t2", "choice")),
  ).toBe("The one with 4 minutes 57 seconds left, 4 minutes 58 seconds, or 4 minutes 59 seconds?");
  expect(cards()).toHaveLength(3);
  expect(results[0]).toContain("No change. Asked");
  expect(
    await ask("The middle one", timer("clear", "t2", "choice"), timer("clear", "t2", "choice")),
  ).toContain("number 2 with 4 minutes 58 seconds left, leaving the 5-minute timers running.");
  expect(
    cards()
      .map((c) => c.props.timerId)
      .sort(),
  ).toEqual(["t1", "t3"]);
  close();
  open();
  await start(5);
  expect(results[0]).toContain("t4: 5 minutes, running");
  expect(results[0]).toContain("t2: 5 minutes, removed");
  await ask(
    "Cancel all timers",
    timer("clear", "t1", "all"),
    timer("clear", "t3", "all"),
    timer("clear", "t4", "all"),
  );
  expect(cards()).toHaveLength(0);
  expect(results[2]).toContain("Timers now: none");
  await advance(5 * MIN);
  expect(rings).toEqual([]);
});

test("a screen action, a name or an unknown id never clears a timer", async () => {
  await start(1);
  await start(5);
  await advance(MIN);
  const before = ids();
  await ask(
    "Clear those",
    (tools) => tools.take_down({ what: "all" }),
    (tools) => tools.take_down({ what: "timers" }),
    timer("clear", "all"),
    timer("clear", "t3"),
    timer("show", "t1"),
    timer("restore", "t2"),
    (tools) => tools.timer({ action: "start", id: "t2", minutes: 5 }),
  );
  expect(ids()).toEqual(before);
  for (const result of results) {
    expect(result).toContain("t1: 1 minute, finished");
    expect(result).toContain("t2: 5 minutes, running, 4 minutes left");
  }
});

test("clear that as the ring starts leaves the counting timer alone", async () => {
  await start(1);
  await start(5);
  let heard!: (ok: boolean) => void;
  playing = new Promise((resolve) => {
    heard = resolve;
  });
  await advance(MIN);
  expect(rings).toHaveLength(1);
  expect(cards().some((c) => c.props.heard)).toBe(false);
  await ask("Clear that", timer("clear", "t1"));
  expect(cards().map((c) => c.props.label)).toEqual(["5 minutes"]);
  heard(true);
  playing = null;
  await advance(4 * MIN);
  expect(rings).toHaveLength(2);
  expect(cards().map((c) => c.props.label)).toEqual(["5 minutes"]);
});

test("undo expires, and never buys extra time after a deadline", async () => {
  await start(1);
  await ask("Cancel the timer", timer("clear", "t1"));
  await advance(MIN);
  expect(await ask("Restore that timer", timer("restore", "t1"))).toContain("time is up");
  await start(30);
  await ask("Cancel the timer", timer("clear", "t2"));
  await advance(15 * MIN);
  await ask("Please bring it back", timer("restore", "t2"));
  expect(results[0]).toContain("No change");
  expect(results[0]).not.toContain("t2:");
  expect(cards()).toHaveLength(0);
});

test("a deadline while the program was closed rings once, then stays heard", async () => {
  await start(2);
  close();
  await advance(125_000);
  open();
  await advance(10);
  expect(rings).toEqual(["2 minutes are up."]);
  close();
  open();
  await advance(1000);
  expect(rings).toHaveLength(1);
  expect(quick.message("Time check")).toContain("t1: 2 minutes, finished");
});

test("upgrade reads a previous alarm array and keeps its card's original length", async () => {
  await start(5);
  const first = cards()[0]!;
  close();
  await advance(70_000);
  const saved = [{ id: first.id, name: "Kitchen", endsAtMs: first.props.endsAtMs }];
  writeFileSync(join(dir, "mirror", "timers.json"), JSON.stringify(saved));
  open();
  expect(quick.message("Time check")).toContain(
    "t1: 5 minutes, running, 3 minutes 50 seconds left",
  );
  await start(10);
  expect(results[0]).toContain("t2: 10 minutes, running");
  await ask("Enlarge the newer one", timer("show", "t2"));
  expect(cards().find((c) => c.priority === 81)?.props.timerId).toBe("t2");
  await ask("Enlarge the first one", timer("show", "t1"));
  expect(
    cards()
      .filter((c) => c.priority === 81)
      .map((c) => c.id),
  ).toEqual([first.id]);
  await advance(230_000);
  expect(rings).toEqual(["5 minutes are up."]);
});

test("a tie needs a distinct fact, and a finished timer never ties with a live one", async () => {
  await start(1);
  await start(1);
  await ask("Stop the one with a minute left", timer("clear", "t2", "choice"));
  expect(cards()).toHaveLength(2);
  expect(results[0]).toContain("t1: 1 minute, running, 1 minute left");
  expect(results[0]).toContain("t2: 1 minute, running, 1 minute left");
  await advance(MIN);
  await start(1);
  expect(await ask("Drop a beep", timer("clear", "t1", "choice"))).toBe(
    "The older one or the newer one?",
  );
  expect(cards()).toHaveLength(3);
  await ask("The first one", timer("clear", "t1", "choice"));
  expect(cards()).toHaveLength(2);
  await ask("Dismiss the one that finished", timer("clear", "t2"));
  expect(cards().map((c) => c.props.timerId)).toEqual(["t3"]);
});

test("a distinct remaining time selects one of two equal lengths, and undo keeps its end", async () => {
  await start(5);
  await advance(MIN);
  await start(5);
  const first = cards().find((c) => c.props.timerId === "t1")!;
  await ask("Cancel one of them", timer("clear", "t1"));
  await ask("The one with four minutes to go", timer("clear", "t1", "choice"));
  expect(ids()).not.toContain(first.id);
  await advance(MIN);
  await ask("Undo that", timer("restore", "t1"));
  expect(cards().find((c) => c.id === first.id)?.props).toEqual(first.props);
});

test("the tie question is the only speech, even if the model tries to act again", async () => {
  await start(5);
  await advance(MIN);
  await start(5);
  guess = "I decided on the first one. ".repeat(10);
  expect(await ask("Remove one", timer("clear", "t1"), set(6))).toBe(
    "The one with 4 minutes left or the one with 5 minutes?",
  );
  expect(cards()).toHaveLength(2);
  await start(5);
  await start(5);
  expect(await ask("Remove one", timer("clear", "t1", "choice"))).toBe(
    "Which one? They're on the glass.",
  );
  expect(cards()).toHaveLength(4);
});

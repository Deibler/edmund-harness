/** The page of a job: who stands where, what is said in what order, and when a helper is called quiet. */
import { describe, expect, test } from "bun:test";
import type { JobHelper, JobLine, JobPage, WorkItem } from "../dashboard/server/chat/types.ts";
import {
  RESULT,
  channelOf,
  kindsIn,
  linesWith,
} from "../dashboard/user-web/src/chat/jobs/entries.ts";
import { sceneOf } from "../dashboard/user-web/src/chat/jobs/spots.ts";
import {
  doingOf,
  hasBegun,
  isQuiet,
  isTurning,
} from "../dashboard/user-web/src/chat/jobs/words.ts";
import { isJob, isReadOnly, readAddress } from "../dashboard/user-web/src/chat/state/address.ts";
import { asOne, eachWork } from "../dashboard/user-web/src/chat/tasks/group.ts";
import { placeOfWork } from "../dashboard/user-web/src/chat/tasks/words.ts";
import { agentLog, amongSteps } from "../dashboard/user-web/src/chat/tasks/work-log.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

const helper = (id: string, more: Partial<JobHelper> = {}): JobHelper => ({
  id,
  name: id,
  role: null,
  copy: false,
  state: "working",
  doing: "Reading",
  startsWhen: null,
  startsAfter: null,
  startedMs: T0,
  heardMs: T0,
  endedMs: null,
  why: null,
  ...more,
});
const waitsFor = (id: string, who: string) =>
  helper(id, { state: "held", startsWhen: `${who} finishes`, startsAfter: who });
const line = (id: string, more: Partial<JobLine> = {}): JobLine => ({
  id,
  at: T0,
  from: "a",
  to: null,
  kind: "said",
  text: id,
  more: null,
  source: null,
  answers: null,
  unanswered: false,
  wrong: null,
  ...more,
});
const started = line("start-0", { from: null, kind: "event" });
const job = (more: Partial<JobPage> = {}): JobPage => ({
  id: "j",
  title: "Saturday's roof",
  outcome: null,
  summary: null,
  task: null,
  startedMs: T0,
  endedMs: null,
  status: "running",
  full: true,
  helpers: [helper("a"), helper("b")],
  lines: [started],
  triggers: [],
  results: [],
  ...more,
});

describe("the drawing of a team", () => {
  const spots = (helpers: JobHelper[], across = 4) =>
    sceneOf(helpers, across).spots.map((s) => [s.helper.id, Math.round(s.x), s.row]);

  test("puts one that waits right under the one it waits for", () => {
    const { spots: all, rows } = sceneOf([helper("a"), helper("b"), waitsFor("c", "a")], 4);
    expect(all.map((s) => [s.helper.id, s.x, s.row, s.after])).toEqual([
      ["a", 25, 0, []],
      ["b", 75, 0, []],
      ["c", 25, 1, ["a"]],
    ]);
    expect(rows).toBe(2);
  });
  test("puts one that waits for all of them under all of them", () => {
    const last = helper("d", { state: "held", startsWhen: "everyone is done" });
    const { spots: all } = sceneOf([helper("a"), helper("b"), waitsFor("c", "a"), last], 4);
    expect(all.at(-1)).toMatchObject({ helper: { id: "d" }, x: 50, row: 2, after: ["c"] });
  });
  test("never puts two in one place, however many there are", () => {
    for (const across of [3, 4]) {
      for (let n = 1; n <= 8; n++) {
        const free = Array.from({ length: n }, (_, i) => helper(`h${i}`));
        const chained = free.map((h, i) => (i % 3 === 2 ? waitsFor(h.id, "h0") : h));
        for (const team of [free, chained]) {
          const at = spots(team, across).map(([, x, row]) => `${x}/${row}`);
          expect(new Set(at).size).toBe(n);
          for (const { row, x } of sceneOf(team, across).spots) {
            const beside = sceneOf(team, across).spots.filter((s) => s.row === row && s.x !== x);
            for (const s of beside) expect(Math.abs(s.x - x)).toBeGreaterThan(100 / across - 0.2);
          }
        }
      }
    }
  });
  test("leaves a gap in the row between for every line that goes through one", () => {
    const crossed: string[] = [];
    for (const across of [3, 4]) {
      for (let n = 1; n <= 8; n++) {
        const free = Array.from({ length: n }, (_, i) => helper(`h${i}`));
        for (const first of ["h0", "h1", "h2"].slice(0, n - 1)) {
          const last = free.map((h, i) => (i === n - 1 ? waitsFor(h.id, first) : h));
          for (const team of [free, last]) {
            const { spots: all } = sceneOf(team, across);
            for (const s of all) {
              const from = all.find((o) => s.after.includes(o.helper.id))?.row ?? -1;
              // Past two rows only the end of the line is drawn (Scene.tsx).
              if (s.row - from !== 2) continue;
              const near = all.filter((o) => o.row === s.row - 1 && Math.abs(o.x - s.x) < 12);
              if (near.length > 0) crossed.push(`${across} across, ${n}: ${s.helper.id}`);
            }
          }
        }
      }
    }
    expect(crossed).toEqual([]);
  });
  test("draws two that wait for each other, which nothing will ever start", () => {
    expect(spots([waitsFor("a", "b"), waitsFor("b", "a")]).map(([id]) => id)).toHaveLength(2);
  });
});

describe("the channel", () => {
  const kinds = (page: JobPage, only: "all" | "questions" = "all") =>
    channelOf(page, only).map((e) => (e.kind === "line" ? e.line.id : e.kind));

  test("is only the team until something has happened", () => {
    expect(hasBegun(job())).toBe(false);
    expect(kinds(job())).toEqual(["scene"]);
    expect(kinds(job({ lines: [started, line("x")] }))).toEqual(["scene", "start-0", "x"]);
  });
  test("begins with what came of it once it is over", () => {
    const over = job({ endedMs: T0 + MIN, status: "done", lines: [started, line("x")] });
    expect(kinds(over)).toEqual([RESULT, "how", "scene", "start-0", "x"]);
    // Stopped before anybody said a word, it is still over.
    expect(kinds(job({ endedMs: T0, status: "stopped" }))[0]).toBe(RESULT);
  });
  test("shows nothing else when it is cut down to questions", () => {
    const lines = [started, line("x"), line("q", { kind: "question" })];
    expect(kinds(job({ lines }), "questions")).toEqual(["q"]);
  });
  test("joins what one says right after the other, and nothing Edmund changed", () => {
    const joined = (...lines: JobLine[]) =>
      channelOf(job({ lines }), "all").flatMap((e) => (e.kind === "line" ? [e.joined] : []));
    expect(joined(line("1"), line("2", { at: T0 + MIN }))).toEqual([false, true]);
    expect(joined(line("1"), line("2", { at: T0 + 5 * MIN }))).toEqual([false, false]);
    expect(joined(line("1"), line("2", { from: "b" }))).toEqual([false, false]);
    expect(joined(line("1"), line("2", { to: "b" }))).toEqual([false, false]);
    const change = { from: "edmund", to: "a", kind: "redirect" } as const;
    expect(joined(line("1", change), line("2", change))).toEqual([false, false]);
  });
  test("says what an answer is to, unless that is right above it", () => {
    const about = (...lines: JobLine[]) =>
      channelOf(job({ lines }), "all").flatMap((e) => (e.kind === "line" ? [e.about?.id] : []));
    const q = line("q", { kind: "question" });
    const a = line("a", { from: "edmund", answers: "q" });
    expect(about(q, a)).toEqual([undefined, undefined]);
    expect(about(q, line("x", { from: "b" }), a)).toEqual([undefined, undefined, "q"]);
  });
  test("offers to be cut down once there is enough of more than one kind", () => {
    const many = Array.from({ length: 14 }, (_, i) => line(`${i}`));
    expect(kindsIn(many)).toEqual([]);
    const mixed = [...many, line("q", { kind: "question" }), line("f", { kind: "finding" })];
    expect(kindsIn(mixed)).toEqual(["all", "questions", "findings"]);
    expect(kindsIn(mixed.slice(-4))).toEqual([]);
  });
});

describe("one helper", () => {
  test("is shown with all it said, all it was told, and nothing between others", () => {
    const lines = [
      line("own"),
      line("other", { from: "b" }),
      line("to it", { from: "edmund", to: "a" }),
      line("to the other", { from: "edmund", to: "b" }),
      line("to all", { from: "edmund" }),
      line("asked by b", { from: "b", to: "a" }),
      line("handed in", { kind: "result" }),
      started,
    ];
    expect(linesWith("a", lines).map((l) => l.id)).toEqual([
      "own",
      "to it",
      "to all",
      "asked by b",
    ]);
  });
  test("has those among its steps, where they were said", () => {
    const item: WorkItem = {
      id: "a",
      kind: "agent",
      title: "a",
      outcome: null,
      status: "running",
      startedMs: T0,
      endedMs: null,
      topicId: null,
      team: null,
      task: null,
    };
    const did = (at: number) => ({ kind: "did" as const, at, label: "reading", on: null });
    const told = line("change", { at: T0 + 2, from: "edmund", to: "a", kind: "redirect" });
    const among = amongSteps([did(T0 + 1), did(T0 + 3)], [told]);
    const log = agentLog(item, { asked: "Do it", result: null }, among);
    expect(log.map((e) => e.kind)).toEqual(["told", "did", "post", "did"]);
    expect(log.at(-1)).toMatchObject({ endedMs: null });
    // Quiet for a while, no step of it is going on.
    const quiet = agentLog(item, { asked: null, result: null }, among, T0 + 3);
    expect(quiet.at(-1)).toMatchObject({ endedMs: T0 + 3 });
  });
  test("that says nothing for a while is not shown as working", () => {
    const h = helper("a", { heardMs: T0 });
    expect([isTurning(h, T0 + MIN), doingOf(h, T0 + MIN)]).toEqual([true, "Reading"]);
    expect([isTurning(h, T0 + 4 * MIN), doingOf(h, T0 + 4 * MIN)]).toEqual([
      false,
      "Last heard from 4 min ago",
    ]);
    // One that has not begun, or is over, has nothing to be quiet about.
    expect(isQuiet(helper("b", { state: "held" }), T0 + 9 * MIN)).toBe(false);
    expect(doingOf(helper("c", { state: "done" }), T0 + 9 * MIN)).toBe("Finished");
  });
});

describe("a job everywhere else", () => {
  const on = (id: string, more: Partial<WorkItem> = {}): WorkItem => ({
    id,
    kind: "agent",
    title: id,
    outcome: null,
    status: "done",
    startedMs: T0,
    endedMs: T0 + MIN,
    topicId: null,
    team: { id: "j", title: "Saturday's roof" },
    task: null,
    ...more,
  });
  test("is one thing, that goes on until the last of them is over", () => {
    const [work, alone] = eachWork([
      on("a"),
      on("b", { status: "running", endedMs: null, startedMs: T0 + 5 }),
      on("c", { team: null, startedMs: T0 - 5 }),
    ]);
    expect(placeOfWork(work!)).toEqual(["job", "j"]);
    expect(asOne(work!)).toMatchObject({
      title: "Saturday's roof",
      status: "running",
      startedMs: T0,
      endedMs: null,
    });
    expect(placeOfWork(alone!)).toEqual(["agent", "c"]);
    const [over] = eachWork([on("a"), on("b", { status: "failed", endedMs: T0 + 9 })]);
    expect(asOne(over!)).toMatchObject({ status: "done", endedMs: T0 + MIN });
  });
  test("has an address of its own, and is looked at", () => {
    expect(readAddress("#job/abc")).toEqual({ page: "job", id: "abc" });
    expect([isJob("job"), isJob("agent"), isJob("tasks")]).toEqual([true, true, false]);
    expect(isReadOnly("job")).toBe(true);
  });
});

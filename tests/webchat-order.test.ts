/** Where the work and the names of topics stand among the messages, and that a refresh moves none. */
import { describe, expect, test } from "bun:test";
import type {
  ChatMessage,
  LiveStep,
  LiveTurn,
  PastTurn,
  Topic,
  WorkItem,
} from "../dashboard/server/chat/types.ts";
import { rowsOf } from "../dashboard/user-web/src/chat/state/layout.ts";
import { placeWork, workNow } from "../dashboard/user-web/src/chat/state/order.ts";

const message = (from: "you" | "edmund", atMs: number): ChatMessage => ({
  id: `m${atMs}`,
  clientId: null,
  atMs,
  from,
  text: "x",
  format: "plain",
  medium: "website",
  files: [],
  reactions: [],
  replyTo: null,
  about: null,
});
const step = (label: string, startedMs: number, endedMs: number | null): LiveStep => ({
  label,
  startedMs,
  endedMs,
});

describe("the work", () => {
  // Asked, looked, said so, looked again, said the rest.
  const steps = [step("first", 1_100, 2_000), step("second", 3_100, 4_000)];
  const said = [message("you", 1_000), message("edmund", 3_000)];
  const running = (steps: LiveStep[]): LiveTurn => ({
    id: "t1",
    startedMs: 1_050,
    replyTo: "website",
    phase: "working",
    steps,
    text: "",
  });
  const shown = (messages: ChatMessage[], past: PastTurn[], turn: LiveTurn | null) =>
    messages.map((_, i) => {
      const { above, below } = placeWork(messages, past, turn).get(i) ?? {};
      return [above?.steps.map((s) => s.label), below?.steps.map((s) => s.label)];
    });

  test("stands before what he said after it, while it happens", () => {
    expect(shown(said, [], running(steps))).toEqual([
      [undefined, undefined],
      [["first"], undefined],
    ]);
    const now = workNow(said, running(steps));
    expect(now.steps.map((s) => s.label)).toEqual(["second"]);
    expect([now.said, now.startedMs]).toEqual([true, 3_000]);
  });

  test("stands in the same place when the turn is over, and after a refresh", () => {
    const past: PastTurn[] = [{ id: "t1", startedMs: 1_050, endedMs: 5_100, steps }];
    const whole = [...said, message("edmund", 5_000)];
    const over = shown(whole, past, null);
    expect(over).toEqual([
      [undefined, undefined],
      [["first"], undefined],
      [["second"], undefined],
    ]);
    expect(over.slice(0, 2)).toEqual(shown(said, [], running(steps)));
  });

  test("what he did after his last word is under it", () => {
    const past: PastTurn[] = [{ id: "t1", startedMs: 1_050, endedMs: 4_500, steps }];
    expect(shown(said, past, null)[1]).toEqual([["first"], ["second"]]);
  });

  test("a message from before the turn, or from the next one, is not its own", () => {
    const past: PastTurn[] = [{ id: "t1", startedMs: 1_050, endedMs: 4_500, steps }];
    const others = [message("edmund", 900), message("edmund", 60_000)];
    expect(shown(others, past, null)).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ]);
  });
});

describe("the name of a topic", () => {
  const HOUR = 3_600_000;
  const topic = (id: string, ...spans: Array<[number, number]>): Topic => ({
    id,
    title: id,
    summary: "",
    area: "home",
    state: "open",
    lastMs: 0,
    spans,
    facts: [],
    day: null,
    next: null,
  });
  /** Four sittings, five messages each, a minute apart. */
  const talk = [0, 1, 2, 3].flatMap((n) =>
    [0, 1, 2, 3, 4].map((i) => message(i % 2 ? "edmund" : "you", n * 3 * HOUR + i * 60_000)),
  );
  const at = (sitting: number, from: number, to: number): [number, number] => [
    sitting * 3 * HOUR + from * 60_000,
    sitting * 3 * HOUR + to * 60_000,
  ];
  const names = (topics: Topic[]) =>
    rowsOf(talk, { topics }).flatMap((r, i) => (r.topic ? [`${i} ${r.topic.id}`] : []));

  test("is said once, over a sitting that was mostly about it", () => {
    expect(names([topic("roof", at(1, 0, 3)), topic("race", at(1, 4, 4))])).toEqual(["5 roof"]);
  });

  test("is not said for a talk that went back and forth, nor for the one still going on", () => {
    const back = [topic("roof", at(1, 0, 0), at(1, 2, 2)), topic("race", at(1, 1, 1), at(1, 3, 3))];
    expect(names(back)).toEqual([]);
    expect(names([topic("roof", at(3, 0, 4))])).toEqual([]);
  });

  test("is not said again when the next sitting goes on with it", () => {
    expect(names([topic("roof", at(1, 0, 4), at(2, 0, 4))])).toEqual(["5 roof"]);
  });
});

describe("a job", () => {
  const team = { id: "job", title: "The roof", about: null };
  const work = (id: string, startedMs: number, endedMs: number | null, more = {}): WorkItem => ({
    id,
    kind: "agent",
    title: id,
    team,
    topicId: null,
    task: null,
    outcome: null,
    status: endedMs === null ? "running" : "done",
    startsWhen: null,
    startedMs,
    endedMs,
    ...more,
  });
  const MIN = 60_000;
  const under = (messages: ChatMessage[], items: WorkItem[]) =>
    rowsOf(messages, { work: items }).map((r) => r.tasks.map((t) => t.id));

  test("stands in one place with everyone on it, however far apart they began", () => {
    const said = [message("you", 1_000), message("edmund", 3_000), message("edmund", 30 * MIN)];
    const items = [
      work("late", 29 * MIN, null),
      work("a", 2_000, 20 * MIN),
      work("b", 2_100, null),
    ];
    expect(under(said, items)).toEqual([[], ["a", "b", "late"], []]);
  });

  test("is not shown as over because one of them is", () => {
    // He has not told of it, so it is not shown yet, and then neither is the one that finished.
    const asked = [message("you", 1_000)];
    expect(under(asked, [work("a", 2_000, 9_000), work("b", 2_100, null)])).toEqual([[]]);
    expect(under(asked, [work("a", 2_000, 9_000), work("b", 2_100, 9_500)])).toEqual([["a", "b"]]);
    // Two that are on nothing together are each by themselves.
    const apart = [work("a", 2_000, 9_000, { team: null }), work("b", 2_100, null, { team: null })];
    expect(under(asked, apart)).toEqual([["a"]]);
  });
});

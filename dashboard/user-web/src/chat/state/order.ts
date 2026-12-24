import type { ChatMessage, LiveStep, LiveTurn, PastTurn } from "@api/chat/types";

/**
 * Where the work stands among the words. What he did before a message is above
 * it and what he did after it is below, by the clock and nothing else, so it
 * reads the same while it happens, when it is done, and after a refresh.
 */

/** What he did between two things he said. */
export type Stretch = { key: string; steps: LiveStep[]; startedMs: number; endedMs: number | null };

/** A text can reach Messages a moment after the turn that sent it was over. */
const LATE_MS = 5_000;

type Turn = Pick<LiveTurn | PastTurn, "id" | "startedMs" | "steps"> & { endedMs: number | null };

/** A turn's steps, cut where he said something. `rest` is what came after the last of it. */
function cut(turn: Turn, messages: readonly ChatMessage[]) {
  const until = turn.endedMs === null ? Number.POSITIVE_INFINITY : turn.endedMs + LATE_MS;
  const above: Array<[index: number, Stretch]> = [];
  let from = turn.startedMs;
  let last = -1;
  const stretch = (to: number | null): Stretch => ({
    key: `${turn.id}/${from}`,
    steps: turn.steps.filter((s) => s.startedMs >= from && (to === null || s.startedMs < to)),
    startedMs: from,
    endedMs: to,
  });
  for (const [i, m] of messages.entries()) {
    if (m.from !== "edmund" || m.atMs < turn.startedMs || m.atMs > until) continue;
    above.push([i, stretch(m.atMs)]);
    from = m.atMs;
    last = i;
  }
  return { above, last, rest: { ...stretch(null), endedMs: turn.endedMs } };
}

export type Placed = { above?: Stretch; below?: Stretch };

/** The work beside each message, by its place in the list. */
export function placeWork(
  messages: readonly ChatMessage[],
  past: readonly PastTurn[],
  running: LiveTurn | null,
): Map<number, Placed> {
  const placed = new Map<number, Placed>();
  const put = (i: number, what: Placed) => placed.set(i, { ...placed.get(i), ...what });
  const turns: Turn[] = running ? [...past, { ...running, endedMs: null }] : [...past];
  for (const turn of turns) {
    const { above, last, rest } = cut(turn, messages);
    for (const [i, stretch] of above) if (stretch.steps.length > 0) put(i, { above: stretch });
    // While it runs, the rest is what he is doing now, and stands under everything (Now.tsx).
    if (turn.endedMs !== null && last >= 0 && rest.steps.length > 0) put(last, { below: rest });
  }
  return placed;
}

/** What the running turn has done since he last said something. */
export function workNow(
  messages: readonly ChatMessage[],
  running: LiveTurn,
): Stretch & { said: boolean } {
  const { last, rest } = cut({ ...running, endedMs: null }, messages);
  return { ...rest, said: last >= 0 };
}

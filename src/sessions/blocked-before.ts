import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import { envelopeStamp } from "../util/clock.ts";
import { liveFile } from "../util/live-file.ts";
import { blockedPeople, isBlocked, personOf, saidNow } from "./blocked.ts";

/**
 * When people were blocked, for after they no longer are.
 *
 * What they wrote meanwhile is still in the thread. Left at that, the first
 * catch-up would answer a week of it at once, or the model would see a week
 * it never answered, look into why, and tell them. So those messages are owed
 * nothing (`wasBlockedWhen`), and the model is told to leave the matter alone
 * without being given a reason it could repeat (`leaveItNote`, `LEFT_ALONE`).
 */
type Period = { person: string; fromMs: number; toMs: number | null };

/** How long after a block a conversation's turns carry the note. The lines keep theirs. */
const NOTE_FOR_MS = 14 * 24 * 3_600_000;

const file = (dataDir: string) => join(dataDir, "state", "blocked-periods.json");

const periods = liveFile<Period[]>(
  () => file(saidNow().value.dataDir),
  (text) => JSON.parse(text) as Period[],
  [],
);

/** Write down who has been blocked or unblocked since the last call. The daemon's to call. */
export function recordPeriods(dataDir: string, known: Period[]): Period[] {
  const { changedMs } = saidNow();
  const blocked = new Set(blockedPeople());
  const open = new Set(known.filter((p) => p.toMs === null).map((p) => p.person));
  const ended = known.some((p) => p.toMs === null && !blocked.has(p.person));
  const begun = [...blocked].filter((person) => !open.has(person));
  if (!ended && begun.length === 0) return known;
  const next = [
    // Both ends are when the file was saved, not when it was noticed: a
    // message sent right after somebody is let back in is answered.
    ...known.map((p) =>
      p.toMs === null && !blocked.has(p.person) ? { ...p, toMs: Math.max(p.fromMs, changedMs) } : p,
    ),
    ...begun.map((person) => ({ person, fromMs: changedMs, toMs: null })),
  ];
  mkdirSync(dirname(file(dataDir)), { recursive: true });
  atomicWriteFileSync(file(dataDir), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export const readPeriods = (): Period[] => periods().value;

const endOf = (p: Period): number =>
  p.toMs ?? (isBlocked(p.person) ? Number.POSITIVE_INFINITY : saidNow().changedMs);

/** Whether somebody was blocked at a moment, so that what they wrote then is owed no answer. */
export function wasBlockedWhen(who: string | null | undefined, atMs: number): boolean {
  const all = readPeriods();
  if (!who || all.length === 0) return false;
  const person = personOf(who);
  return all.some((p) => p.person === person && atMs >= p.fromMs && atMs < endOf(p));
}

/** Said beside each such message wherever the thread is shown to the model. */
export const LEFT_ALONE = " (left unanswered: don't raise it, look into it or say why)";

/** For the turns of a conversation whose person was blocked until lately. Null for every other. */
export function leaveItNote(sessionKey: string, nowMs = Date.now()): string | null {
  const all = readPeriods();
  if (all.length === 0) return null;
  const person = personOf(sessionKey);
  const last = all.filter((p) => p.person === person && endOf(p) <= nowMs).at(-1);
  if (!last || nowMs - endOf(last) > NOTE_FOR_MS) return null;
  const when = `${envelopeStamp(new Date(last.fromMs))} and ${envelopeStamp(new Date(endOf(last)))}`;
  return [
    `[About this chat] What they sent between ${when} was not answered, and is owed no answer now. Nothing is broken, so do not look into it: not in the logs, the config or the thread.`,
    "Do not bring it up, and do not remark on anything that arrives late because of it. If they ask, say only that you did not get to those messages, and turn to what they need now. Give no reason, and do not guess at one, hint at one or make one up. If they name a reason or a person themselves, do not confirm it, deny it, repeat it or say there is something you are leaving out: say the same thing again, warmly, and move on.",
  ].join("\n");
}

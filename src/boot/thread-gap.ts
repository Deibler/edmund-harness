/**
 * What a conversation's set-aside thread missed: its texts and what was
 * spoken on its calls, in the order they happened (src/model/thread-park.ts
 * says why). Wired here because it reads both the chat and the call record,
 * which sit above the model layer that needs the answer.
 */
import { existsSync } from "node:fs";
import { CallStore, callsDbPath } from "../calls/store.ts";
import type { CallRecord, Utterance } from "../calls/types.ts";
import { type ThreadDeps, recentThreadWindow } from "../channels/history.ts";
import { type ThreadGapReader, setThreadGapReader } from "../model/thread-park.ts";
import type { SessionKey } from "../sessions/key.ts";
import { historyStamp } from "../util/clock.ts";

type Calls = {
  callsSince(sessionKey: SessionKey, sinceMs: number): CallRecord[];
  liveCall(sessionKey: SessionKey): CallRecord | null;
  utterances(callId: string): Utterance[];
};

type Line = { atMs: number; line: string };

/** What was said aloud on a conversation's calls in a stretch of time. */
export function spokenLines(
  calls: Calls,
  sessionKey: SessionKey,
  sinceMs: number,
  untilMs: number,
): Line[] {
  const records = [...calls.callsSince(sessionKey, sinceMs)];
  const live = calls.liveCall(sessionKey);
  if (live && !records.some((call) => call.id === live.id)) records.push(live);
  const out: Line[] = [];
  for (const call of records) {
    for (const said of calls.utterances(call.id)) {
      if (said.atMs <= sinceMs || said.atMs >= untilMs) continue;
      const who = said.speaker === "edmund" ? "You" : call.conversation.label;
      // A line a barge-in cut off was never heard, and the model that said
      // it knew that. The thread catching up has to know it too.
      const unheard = said.speaker === "edmund" && !said.heard ? " (cut off, not heard)" : "";
      out.push({
        atMs: said.atMs,
        line: `  [${who} · ${historyStamp(said.atMs)} · on a call] ${said.text}${unheard}`,
      });
    }
  }
  return out;
}

/**
 * The reader. `whole` is false when the chat held more in the stretch than
 * one read returns (`[behavior] history_messages`): a thread is carried on
 * only when it can be shown everything, so that case starts a new one.
 */
export function threadGapReader(deps: ThreadDeps, calls: () => Calls | null): ThreadGapReader {
  return (sessionKey, chatGuid, sinceMs, untilMs) => {
    const until = untilMs ?? Number.POSITIVE_INFINITY;
    const window = recentThreadWindow(sessionKey, chatGuid, deps, {
      sinceMs,
      ...(untilMs !== undefined ? { beforeMs: untilMs } : {}),
    });
    const texts: Line[] = window.lines.map((line, i) => ({
      atMs: line.timestampMs,
      line: window.formatted[i] ?? "",
    }));
    const store = calls();
    const spoken = store ? spokenLines(store, sessionKey, sinceMs, until) : [];
    const limit = deps.config.behavior.history_messages;
    return {
      lines: [...texts, ...spoken].sort((a, b) => a.atMs - b.atMs).map((entry) => entry.line),
      whole: limit > 0 && window.lines.length < limit,
    };
  };
}

/** Set the reader for this process. Calls are read from their own database,
 *  opened when first needed and only if it is there. */
export function wireThreadGap(deps: ThreadDeps, dataDir: string): void {
  let store: CallStore | null = null;
  setThreadGapReader(
    threadGapReader(deps, () => {
      if (!store && existsSync(callsDbPath(dataDir))) store = new CallStore(dataDir);
      return store;
    }),
  );
}

/**
 * Messages shown to a Codex turn while it runs.
 *
 * A Claude worker reads a new message from its input mid-turn
 * (src/claude/mid-turn.ts). A Codex turn is a process that takes one prompt
 * and nothing after it. What does reach its model mid-turn is the context a
 * PostToolUse hook answers with, and every Codex worker already calls the
 * watch after each tool step (codexWatchHookArgs). So a message for a
 * session whose Codex turn is running waits here, and that turn's next hook
 * call takes it (src/watch/server.ts).
 *
 * The limits are Claude's: it is seen at the turn's next tool step, and a
 * turn that takes no further step never sees it, so it stays parked and runs
 * as the next turn. One limit is this path's own: no watch, no hook. With
 * `[watch] mode = "off"` nothing opens here and a message waits for the end
 * of the turn, as it did before.
 *
 * A message counts as seen the moment it is handed to the hook's answer, so
 * the answer must arrive: the server hands nothing over once the hook's own
 * time limit is near.
 */

import { randomUUID } from "node:crypto";
import { type InjectResult, recordSeenMidTurn } from "../claude/mid-turn.ts";
import { asideShown } from "../util/aside.ts";
import { log, shortSession } from "../util/log.ts";

type Waiting = { uuid: string; text: string; onSettled?: (joined: boolean) => void };
type OpenTurn = { turn: string; waiting: Waiting[] };

const openTurns = new Map<string, OpenTurn>();

/**
 * Open a session's running Codex turn to messages. `turn` goes in the hook's
 * address, so only this turn's process is handed them: a job running in a
 * session of its own shares the conversation's key and must not take what
 * was meant for the conversation. `close` ends it; what was not taken was
 * not seen.
 */
export function openCodexTurn(sessionKey: string): { turn: string; close: () => void } {
  const entry: OpenTurn = { turn: randomUUID(), waiting: [] };
  openTurns.set(sessionKey, entry);
  return {
    turn: entry.turn,
    close: () => {
      if (openTurns.get(sessionKey) === entry) openTurns.delete(sessionKey);
      for (const left of entry.waiting.splice(0)) left.onSettled?.(false);
    },
  };
}

/**
 * Leave a message for the session's running Codex turn. Null when no Codex
 * turn is open for it, which sends the caller to the other CLI's worker.
 * `onSettled` learns whether the turn took it.
 */
export function injectIntoCodexTurn(
  sessionKey: string,
  text: string,
  onSettled?: (joined: boolean) => void,
): InjectResult | null {
  const entry = openTurns.get(sessionKey);
  if (!entry) return null;
  const uuid = randomUUID();
  entry.waiting.push({ uuid, text, ...(onSettled ? { onSettled } : {}) });
  return { ok: true, uuid, queued: true };
}

/**
 * What waits for this turn, handed over at one of its tool steps, or null.
 * From here each message counts as seen by the turn.
 */
export function takeForCodexTurn(sessionKey: string, turn: string | null): string | null {
  const entry = openTurns.get(sessionKey);
  if (!entry || entry.turn !== turn || entry.waiting.length === 0) return null;
  const taken = entry.waiting.splice(0);
  recordSeenMidTurn(
    sessionKey,
    taken.map((each) => each.uuid),
  );
  for (const each of taken) each.onSettled?.(true);
  log.info("mid-turn", "handed to the running turn at a tool step", {
    session: shortSession(sessionKey),
    messages: taken.length,
  });
  return taken.map((each) => asideShown(each.text)).join("\n\n");
}

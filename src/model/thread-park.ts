/**
 * A thread per CLI for one conversation.
 *
 * A conversation's turns can run on two CLIs: its main model on one, and a
 * call, or the model it is switched to, on the other. Neither can read the
 * other's thread. Until 2026-12-18 the row kept one thread, so a turn on the
 * other CLI dropped it: a call on a Claude model inside a conversation whose
 * main model is on Codex started the conversation over twice, once at the
 * call and once on the way back.
 *
 * Now the outgoing thread is set aside with the moment it stopped seeing the
 * conversation, and a later turn on its CLI carries it on. A thread that is
 * carried on has missed what was said meanwhile, texts and anything spoken
 * on a call, so its first turn back is shown all of it (`threadGapBlock`).
 * It is carried on only when all of it can be shown: otherwise the turn
 * starts a new thread with the recent conversation, as a switch always did.
 */
import { log } from "../util/log.ts";
import type { ModelBackend } from "./backend.ts";

type ParkedThread = {
  id: string;
  /** The moment this thread stopped seeing the conversation. */
  atMs: number;
  /** The prompt fingerprint it was started under: restored with it, so the
   *  runner's own check for an edited persona still sees the truth. */
  promptHash: string | null;
};

export type ModelThreads = {
  parked: Partial<Record<ModelBackend, ParkedThread>>;
  /** The current thread was carried on and has not yet been shown what it
   *  missed since this moment. Null once a turn on it has been. */
  behindSinceMs: number | null;
};

const BACKENDS: readonly ModelBackend[] = ["claude", "codex"];

export function readModelThreads(json: string | null | undefined): ModelThreads {
  const empty: ModelThreads = { parked: {}, behindSinceMs: null };
  if (!json) return empty;
  try {
    const raw = JSON.parse(json) as Partial<ModelThreads>;
    const parked: ModelThreads["parked"] = {};
    for (const backend of BACKENDS) {
      const entry = raw.parked?.[backend];
      if (entry && typeof entry.id === "string" && typeof entry.atMs === "number") {
        parked[backend] = {
          id: entry.id,
          atMs: entry.atMs,
          promptHash: typeof entry.promptHash === "string" ? entry.promptHash : null,
        };
      }
    }
    return {
      parked,
      behindSinceMs: typeof raw.behindSinceMs === "number" ? raw.behindSinceMs : null,
    };
  } catch {
    return empty;
  }
}

/** Null when there is nothing to keep, so an ordinary row stays empty. */
export function writeModelThreads(threads: ModelThreads): string | null {
  if (Object.keys(threads.parked).length === 0 && threads.behindSinceMs === null) return null;
  return JSON.stringify(threads);
}

export type ThreadRow = {
  sessionId: string | null;
  backend: ModelBackend | null;
  promptHash: string | null;
  modelThreads: string | null;
};

export type ThreadPlan = {
  /** The turn's CLI is not the one the stored thread belongs to. */
  switched: boolean;
  priorBackend: ModelBackend | null;
  /** The thread the turn runs on. Null starts a new one. */
  sessionId: string | null;
  /** A thread set aside earlier is being carried on. */
  restored: boolean;
  /** What to write to the row; null when nothing changes. */
  write: {
    sessionId: string | null;
    backend: ModelBackend;
    promptHash: string | null;
    modelThreads: string | null;
  } | null;
};

/**
 * What a turn on `next` does with the conversation's threads. Rows with an
 * id and no backend are Claude rows.
 *
 * `canCarry(sinceMs)` says whether everything said since that moment can be
 * shown to a thread carried on from it. `maxParkedMs` is how long a thread
 * may sit aside (0 for no limit), the same idle limit a live thread has.
 */
export function planThread(
  row: ThreadRow,
  next: ModelBackend,
  nowMs: number,
  opts: { maxParkedMs: number; canCarry: (sinceMs: number) => boolean },
): ThreadPlan {
  const prior = row.backend ?? (row.sessionId ? "claude" : null);
  if (prior === null || prior === next) {
    return {
      switched: false,
      priorBackend: prior,
      sessionId: row.sessionId,
      restored: false,
      write: null,
    };
  }
  const threads = readModelThreads(row.modelThreads);
  const parked = { ...threads.parked };
  // The outgoing thread, as far behind as it already was: one carried on and
  // set aside again before any turn caught it up has still seen nothing
  // since it was first set aside.
  if (row.sessionId) {
    parked[prior] = {
      id: row.sessionId,
      atMs: threads.behindSinceMs ?? nowMs,
      promptHash: row.promptHash,
    };
  } else {
    delete parked[prior];
  }
  const candidate = parked[next] ?? null;
  delete parked[next];
  const usable =
    candidate !== null &&
    (opts.maxParkedMs <= 0 || nowMs - candidate.atMs <= opts.maxParkedMs) &&
    opts.canCarry(candidate.atMs);
  return {
    switched: true,
    priorBackend: prior,
    sessionId: usable ? candidate.id : null,
    restored: usable,
    write: {
      sessionId: usable ? candidate.id : null,
      backend: next,
      promptHash: usable ? candidate.promptHash : row.promptHash,
      modelThreads: writeModelThreads({
        parked,
        behindSinceMs: usable ? candidate.atMs : null,
      }),
    },
  };
}

/** What was said in a conversation over a stretch of time. */
export type ThreadGap = {
  /** Oldest first, as an envelope shows a line. */
  lines: string[];
  /** False when the stretch held more than `lines` shows. */
  whole: boolean;
};

/**
 * Reads what was said in a conversation from `sinceMs` up to `untilMs` (now
 * when left out): its texts and what was spoken on its calls. Set once at
 * start (src/boot/thread-gap.ts), because reading chats and calls belongs to
 * layers above this one. With none set, no thread is carried on.
 */
export type ThreadGapReader = (
  sessionKey: string,
  chatGuid: string,
  sinceMs: number,
  untilMs?: number,
) => ThreadGap;

let gapReader: ThreadGapReader | null = null;

export function setThreadGapReader(reader: ThreadGapReader | null): void {
  gapReader = reader;
}

/** Null when there is no reader, or the read failed. */
export function readThreadGap(
  sessionKey: string,
  chatGuid: string,
  sinceMs: number,
  untilMs?: number,
): ThreadGap | null {
  if (!gapReader) return null;
  try {
    return gapReader(sessionKey, chatGuid, sinceMs, untilMs);
  } catch (err) {
    log.warn("model", "could not read what a set-aside thread missed", {
      session: sessionKey,
      err: (err as Error).message.slice(0, 200),
    });
    return null;
  }
}

/** The most a first turn back is shown. About 6k tokens. */
export const THREAD_GAP_LIMIT_CHARS = 24_000;

const gapChars = (lines: readonly string[]) => lines.reduce((n, line) => n + line.length + 1, 0);

/** Whether a thread can be shown everything it missed. */
export function gapFits(gap: ThreadGap | null): boolean {
  if (!gap?.whole) return false;
  return gapChars(gap.lines) <= THREAD_GAP_LIMIT_CHARS;
}

export const THREAD_GAP_HEADING = "[What this thread missed]";

/**
 * The block a carried-on thread's first turn back opens with. A gap that no
 * longer fits (it grew while turns failed) keeps its newest lines and says
 * that the older ones are left out.
 */
export function threadGapBlock(gap: ThreadGap, sinceMs: number): string {
  let lines = gap.lines;
  let cut = !gap.whole;
  while (lines.length > 1 && gapChars(lines) > THREAD_GAP_LIMIT_CHARS) {
    lines = lines.slice(1);
    cut = true;
  }
  const since = new Date(sinceMs).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return [
    THREAD_GAP_HEADING,
    `Since ${since} this conversation went on without this thread: those turns ran on a different model, which kept its own record. Everything said meanwhile is below, oldest first. Lines marked "on a call" were spoken aloud. The lines that are yours are things you said: treat all of it as part of the conversation you remember.`,
    ...(cut
      ? ["(Older messages from this stretch are left out. Read them with your history tools.)"]
      : []),
    ...lines,
    "[End of what this thread missed]",
  ].join("\n");
}

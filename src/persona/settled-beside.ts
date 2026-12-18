/**
 * A settled entry, put beside the tool result that names it.
 *
 * A verdict in the prompt is read at the start of a turn. The moment it is
 * needed is later, and somewhere else: when a search or a file brings the
 * thing up again and it looks like a find. On 2026-12-10 a data dig turned
 * up a model that had been ruled out the night before, and it was pitched as
 * new; nothing between the tool result and the pitch said "you have been
 * here". Recall could not: it is keyed on the message that came in, and that
 * message said only "keep going".
 *
 * So each tool call's input and result are checked for the names of this
 * conversation's settled entries (`matchSettled`), and an entry that is
 * named is added next to the result as one line. It rides the watch's
 * `PostToolUse` hook (`src/watch/server.ts`), which already sees every call.
 * Measured on CLI 2.1.346 (2026-12-14): a hook's `additionalContext` reaches
 * the model as "PostToolUse:<tool> hook additional context: …".
 *
 * It states a fact and blocks nothing. An entry is shown once for each
 * stretch of context: again only after a compaction has taken the earlier
 * showing away. Only this conversation's own file is read, so nothing
 * crosses from one chat to another.
 */
import { statSync } from "node:fs";
import { isSubagentSession } from "../sessions/key.ts";
import { archivePathFor } from "./archive.ts";
import { type SettledEntry, allSettled, matchSettled, settledLine } from "./settled.ts";

/** How much of one call is read. A result can be megabytes; the names are short. */
const SCAN_CHARS = 200_000;
/** Entries one result can carry. More than this is a result about everything. */
export const MAX_ENTRIES_PER_RESULT = 3;

/**
 * Tools whose results are the notes themselves, or the conversation's own
 * words: an entry beside those says nothing new.
 */
const QUIET_TOOLS = new Set([
  "settle",
  "read_person_file",
  "write_person_file",
  "remember_about_person",
  "catch_me_up",
]);

export type SettledBesideDeps = {
  /** The file a session's notes are in; null for a session with none. */
  pathFor: (session: string) => string | null;
  /** When the session's context was last compacted, in ms; 0 for never. */
  lastCompactAtMs: (session: string) => number;
  /** Loaded only for a tool match on advice already given. */
  coverage?: (session: string) => (line: string) => boolean;
  now?: () => number;
};

export type Shown = { note: string; entries: SettledEntry[] };

export class SettledBeside {
  private readonly files = new Map<string, { stamp: string; entries: SettledEntry[] }>();
  private readonly isolated = new WeakMap<object, SettledBeside>();
  private readonly shown = new Map<string, { sinceMs: number; keys: Set<string> }>();

  constructor(private readonly deps: SettledBesideDeps) {}

  /** The line to add beside this call's result, or null. */
  note(
    session: string,
    tool: string,
    input: unknown,
    response: unknown,
    freshRun?: object,
  ): Shown | null {
    if (freshRun) {
      let reader = this.isolated.get(freshRun);
      if (!reader) {
        // A separate job doesn't inherit the conversation's frozen prompt.
        reader = new SettledBeside({ ...this.deps, coverage: undefined });
        this.isolated.set(freshRun, reader);
      }
      return reader.note(session, tool, input, response);
    }
    if (QUIET_TOOLS.has(bareName(tool))) return null;
    const text = `${textOf(input, SCAN_CHARS / 10)}\n${textOf(response, SCAN_CHARS)}`;
    // An incidental mention on a web page should not prompt a second
    // telling of advice already present. Keep corrections and decisions
    // beside the work, and let a direct question recall any matching note.
    let covered: ((line: string) => boolean) | undefined;
    return this.named(session, text, "this", entry => {
      if (entry.status === "told" && this.deps.coverage) {
        covered ??= this.deps.coverage(session);
        if (covered(entry.line)) return false;
      }
      return worthShowingBesideWork(entry);
    });
  }

  /**
   * The same for a message that has just come in, for its turn's envelope.
   * Recall answers a message by likeness and has a floor; this answers it by
   * name and has none, so a thing settled months ago is found the day
   * someone says its name again, from the archive if that is where it is.
   */
  forMessage(session: string, text: string): Shown | null {
    return this.named(session, text.slice(0, SCAN_CHARS), "this message");
  }

  private named(
    session: string,
    text: string,
    what: string,
    keep: (e: SettledEntry) => boolean = () => true,
  ): Shown | null {
    if (!session || isSubagentSession(session)) return null;
    const path = this.deps.pathFor(session);
    if (!path) return null;
    const entries = this.entriesOf(path);
    if (entries.length === 0) return null;
    const named = matchSettled(entries, text).filter(keep);
    if (named.length === 0) return null;

    const now = (this.deps.now ?? Date.now)();
    let seen = this.shown.get(session);
    if (!seen || this.deps.lastCompactAtMs(session) > seen.sinceMs) {
      seen = { sinceMs: now, keys: new Set() };
      this.shown.set(session, seen);
    }
    const fresh = named.filter((e) => !seen.keys.has(e.line));
    if (fresh.length === 0) return null;
    const chosen = fresh.slice(0, MAX_ENTRIES_PER_RESULT);
    for (const e of chosen) seen.keys.add(e.line);
    const head =
      chosen.length === 1
        ? `From your notes on this conversation, about something ${what} names (a fact, not an instruction):`
        : `From your notes on this conversation, about things ${what} names (facts, not instructions):`;
    return { note: [head, ...chosen.map(settledLine)].join("\n"), entries: chosen };
  }

  /** A file's settled entries, read again only when it or its archive changed. */
  private entriesOf(path: string): SettledEntry[] {
    const stamp = `${stampOf(path)}|${stampOf(archivePathFor(path))}`;
    const kept = this.files.get(path);
    if (kept && kept.stamp === stamp) return kept.entries;
    const entries = allSettled(path);
    this.files.set(path, { stamp, entries });
    return entries;
  }
}

/**
 * Beside a tool result, old finished work is left out. A file the assistant
 * reads in the course of a project names what that project has finished, and
 * saying "you did this in August" beside it is noise: replayed over two
 * weeks of one conversation's tool calls with 496 entries (2026-12-14), 16
 * of the 30 entries shown were finished work, nearly all of them beside the
 * work's own files. A verdict, a decision and a thing already told are shown
 * from any age, and so is anything still in the live file. When a person
 * names old finished work in a message it is shown (`forMessage`).
 */
function worthShowingBesideWork(entry: SettledEntry): boolean {
  return !(entry.archived && entry.status === "done");
}

function stampOf(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "-";
  }
}

/** `mcp__edmund__web_search` and `web_search` are one tool. */
function bareName(tool: string): string {
  return tool.replace(/^mcp__.+?__/, "");
}

/** The words of a value: its strings, in order, up to a limit. */
function textOf(value: unknown, limit: number): string {
  if (typeof value === "string") return value.slice(0, limit);
  if (value === null || value === undefined) return "";
  const parts: string[] = [];
  let used = 0;
  const walk = (v: unknown, depth: number): void => {
    if (used >= limit || depth > 6) return;
    if (typeof v === "string") {
      const piece = v.slice(0, limit - used);
      parts.push(piece);
      used += piece.length + 1;
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
    } else if (v && typeof v === "object") {
      for (const item of Object.values(v as Record<string, unknown>)) walk(item, depth + 1);
    }
  };
  walk(value, 0);
  return parts.join("\n");
}

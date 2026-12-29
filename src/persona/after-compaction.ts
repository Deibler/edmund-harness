/**
 * A conversation's notes, put back in front of the model after a compaction.
 *
 * The prompt's copy of a person or group file is frozen while a worker is
 * warm (`src/model/subject-freeze.ts`), so what is written to the file during
 * a working session reaches the model once, in one turn's envelope. A
 * compaction replaces that turn with a summary. In the week of 2026-12-07
 * one conversation was compacted 58 times, and a verdict written at 01:56
 * was pitched again as a find at 10:35 and once more four days later: the
 * note was in the file both times and in the context neither.
 *
 * So after every compaction, manual or the CLI's own, this is added beside
 * the thread (`scripts/post-compact-notes.ts`): what the prompt still says
 * that the file no longer does, what was settled since the
 * prompt was written, then the other lines added since, newest kept when
 * there is no room. It is built from the file, not from the summary, and it
 * says so: where the two differ the file is the record.
 *
 * Measured on CLI 2.1.346 (2026-12-14): a second `SessionStart` hook under
 * the `compact` matcher has its own 10,000 characters, and both hooks'
 * context reached the model after an automatic compaction.
 */
import { existsSync, readFileSync } from "node:fs";
import { groupFilePath, personFilePath } from "../model/persona.ts";
import { sincePrompt, snapshotPathFor } from "../model/subject-freeze.ts";
import { isGroupSession, isSubagentSession, profileIdFromKey } from "../sessions/key.ts";
import { parseSettledLine, readSettled, settledLine } from "./settled.ts";

/** Under the CLI's 10,000-character limit for one hook's context. */
export const NOTES_AFTER_COMPACTION_CHARS = 6_000;

const HEAD =
  "Your notes on this conversation, added back after the compaction. They are the record: where the summary differs from them, they hold.";

/** The file a conversation's notes are in, or null for a session with none. */
export function subjectPathForSession(sessionKey: string): string | null {
  if (!sessionKey || isSubagentSession(sessionKey)) return null;
  const id = profileIdFromKey(sessionKey);
  if (!id || id === sessionKey) return null;
  return isGroupSession(sessionKey) ? groupFilePath(id) : personFilePath(id);
}

export function notesAfterCompaction(opts: {
  dataDir: string;
  sessionKey: string;
  /** For tests: the file to read in place of the session's own. */
  livePath?: string;
  limitChars?: number;
}): string | null {
  const livePath = opts.livePath ?? subjectPathForSession(opts.sessionKey);
  if (!livePath || !existsSync(livePath)) return null;
  const body = readFileSync(livePath, "utf8");
  const since = sincePrompt(snapshotPathFor(opts.dataDir, opts.sessionKey), body, livePath);
  return buildNotes(
    body,
    since?.added ?? null,
    opts.limitChars ?? NOTES_AFTER_COMPACTION_CHARS,
    since?.changed ?? null,
  );
}

/**
 * The text itself. `added` is null when the conversation has no kept prompt
 * text to compare with; then everything settled is given, since none of it
 * is known to be in the prompt.
 */
export function buildNotes(
  body: string,
  added: { text: string; section: string }[] | null,
  limitChars: number,
  /** What the prompt says that no longer holds; it comes first, and whole. */
  changed: string | null = null,
): string | null {
  const addedSet = added ? new Set(added.map((l) => l.text)) : null;
  const settled = readSettled(body)
    .filter((e) => addedSet === null || addedSet.has(e.line.trim()))
    .reverse();
  const others = (added ?? []).filter((l) => parseSettledLine(l.text) === null).reverse();
  if (settled.length === 0 && others.length === 0 && !changed) return null;

  const parts: string[] = changed ? [HEAD, "", changed] : [HEAD];
  let used = HEAD.length + (changed?.length ?? 0);
  let left = 0;
  const room = (text: string) => {
    if (used + text.length + 1 > limitChars - 120) return false;
    used += text.length + 1;
    return true;
  };
  if (settled.length > 0) {
    const lines: string[] = [];
    for (const e of settled) {
      const text = settledLine(e);
      if (room(text)) lines.push(text);
      else left += 1;
    }
    if (lines.length > 0) {
      parts.push(
        "",
        addedSet === null
          ? "Settled (do not bring these back as new):"
          : "Settled since this conversation's prompt was written (do not bring these back as new):",
        ...lines,
      );
    }
  }
  if (others.length > 0) {
    // Newest first decides what fits; they are then shown oldest first, by section.
    const fits: { text: string; section: string }[] = [];
    for (const l of others) {
      if (room(`${l.text}  ${l.section}`)) fits.push(l);
      else left += 1;
    }
    if (fits.length > 0) {
      parts.push("", "Other notes added since:");
      let section = "";
      for (const l of fits.reverse()) {
        if (l.section !== section) {
          section = l.section;
          parts.push(`${section || "Notes"}:`);
        }
        parts.push(l.text);
      }
    }
  }
  if (left > 0) {
    parts.push("", `(${left} older not shown here; the whole file: \`read_person_file\`.)`);
  }
  return parts.join("\n");
}

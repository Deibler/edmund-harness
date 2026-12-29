/**
 * What a conversation's kept prompt text says that its file no longer does,
 * and how to say so without writing the prompt again.
 *
 * The prompt's copy of a person or group file is held still while the cache
 * is alive (`subject-freeze.ts`), and until 2026-12-25 any line gone from the
 * file replaced it at once, warm worker or not. That rewrote the whole
 * conversation to the cache every time: 166 times in the five days to
 * 2026-12-25, about $44 a day, nearly all of them one settled entry updated
 * or the nightly rules pass. What a turn needs is the correction, not a new
 * copy of everything around it, so it is told in the turn's envelope.
 *
 * Three ways a line goes, told apart by the archive's headings:
 *   - moved for room (`kept`): it still holds, nothing to say;
 *   - replaced or finished (`revoked`), or one of the operating principles,
 *     which are rewritten as a list: told;
 *   - neither: somebody asked for it to be forgotten, or edited the file by
 *     hand. No words for that belong in the conversation, so the prompt is
 *     written again without it, as it always was.
 */
import { aboutKey } from "../util/name-match.ts";
import { SETTLED_LINE_RE } from "./archive-lines.ts";

/** The most that is told. More than this and the prompt is written again:
 *  a list of ten rules is at most 3.2 KB. Under what the hook after a
 *  compaction may add (`NOTES_AFTER_COMPACTION_CHARS`), which repeats it. */
export const CHANGES_BLOCK_BYTES = 4096;

const HEAD =
  "Changed in your notes since this conversation's prompt was written. The prompt still shows the old wording; go by this instead:";

export type Line = { text: string; section: string };

/** One thing the prompt says that the file no longer does. */
export type Change = {
  /** The same for as long as it is the same part of the prompt that is out of date. */
  id: string;
  /** What to go by, as it is shown. */
  text: string;
  /** The file's own lines this shows, which are then not shown again as additions. */
  lines: string[];
};

export type PromptChanges = {
  /** A line went that nothing recorded: only a new prompt will do. */
  unexplained: boolean;
  changes: Change[];
};

const isRules = (section: string) => section.toLowerCase().startsWith("operating principles");
/** The pass's own remark over the rules (when, from how much), not a rule. */
const isRemark = (text: string) => /^_\(.*\)_$/.test(text);

/** The lines that say something: no blanks, headings, or remarks of the renderer's or the rules pass's. */
export function contentLines(body: string): Line[] {
  const out: Line[] = [];
  let section = "";
  for (const raw of body.split("\n")) {
    const text = raw.trim();
    if (!text) continue;
    if (/^##\s/.test(text)) {
      section = text.replace(/^#+\s*/, "");
      continue;
    }
    if (/^#/.test(text) || isRendererNote(text) || (isRules(section) && isRemark(text))) continue;
    out.push({ text, section });
  }
  return out;
}

function isRendererNote(text: string): boolean {
  return (
    /^\(\d+ (older entries|older entry|more) not shown\)$/.test(text) ||
    text.startsWith("_These notes are cut to fit")
  );
}

export function promptChanges(
  shownText: string,
  live: Line[],
  /** Read only when a line is gone, which on most turns none is. */
  archive: () => { kept: Set<string>; revoked: Set<string> },
): PromptChanges {
  const liveSet = new Set(live.map((l) => l.text));
  const gone = contentLines(shownText).filter((l) => !liveSet.has(l.text));
  if (gone.length === 0) return { unexplained: false, changes: [] };

  const changes: Change[] = [];
  const { kept, revoked } = archive();
  let rulesChanged = false;
  for (const line of gone) {
    if (isRules(line.section)) {
      rulesChanged = true;
      continue;
    }
    if (kept.has(line.text)) continue;
    if (!revoked.has(line.text)) return { unexplained: true, changes: [] };
    changes.push(replacementOf(line, live));
  }
  if (rulesChanged) {
    const rules = live.filter((l) => isRules(l.section)).map((l) => l.text);
    // No list left to go by is not something a list can say.
    if (rules.length === 0) return { unexplained: true, changes: [] };
    changes.push({
      id: "rules",
      text: ["Operating principles, the whole list as it stands now:", ...rules].join("\n"),
      lines: rules,
    });
  }
  return { unexplained: false, changes };
}

/** A settled entry's successor has its name, so the old wording need not be repeated. */
function replacementOf(old: Line, live: Line[]): Change {
  const name = settledName(old.text);
  const next = name ? live.find((l) => settledName(l.text) === name) : undefined;
  return next
    ? {
        id: old.text,
        text: `Settled, in place of the earlier entry of that name:\n${next.text}`,
        lines: [next.text],
      }
    : { id: old.text, text: `No longer holds:\n${old.text}`, lines: [] };
}

function settledName(line: string): string | null {
  const about = SETTLED_LINE_RE.exec(line)?.[3];
  return about ? aboutKey(about) : null;
}

/** The block for the envelope or the hook, or null when there is nothing to say. */
export function changesBlock(changes: Change[]): string | null {
  return changes.length === 0 ? null : [HEAD, ...changes.map((c) => c.text)].join("\n");
}

/** Whether all of it can be told. */
export function canBeTold(changes: Change[]): boolean {
  return Buffer.byteLength(changesBlock(changes) ?? "", "utf8") <= CHANGES_BLOCK_BYTES;
}

import { createHash } from "node:crypto";
import { type SettledStatus, parseSettledLine } from "../../persona/settled.ts";

/**
 * A person's notes, read as what they are: points under a heading.
 * Edmund writes them for himself, in shorthand, and the website shows them to
 * the person. So each is found by a key of its own, which is what its plain
 * wording is kept under (`store.ts`): a point that changes is a new note.
 */

export type NotebookNote = {
  key: string;
  /** As he wrote it, without the date and the marks. */
  text: string;
  /** The name it goes by, when he gave it one. */
  about: string | null;
  status: SettledStatus | null;
  /** YYYY-MM-DD. */
  date: string | null;
};
export type NotebookPart = { heading: string; notes: NotebookNote[] };

export const keyOfText = (text: string): string =>
  createHash("sha256").update(text).digest("base64url").slice(0, 16);

const BULLET = /^\s*(?:[-*]|\d+\.)\s+/;
const DATED = /^\*\*(\d{4}-\d\d-\d\d)\*\*\s*[—–:-]*\s*/;
/** "_(nothing here yet)_": a place kept for later, not a note. */
const PLACEHOLDER = /^_\(.*\)_$/;

const plainText = (line: string) => line.replace(/\*\*|`/g, "").trim();

function noteOf(line: string): NotebookNote | null {
  const settled = parseSettledLine(line);
  if (settled) {
    const { about, note, status, date } = settled;
    return { key: keyOfText(line), text: plainText(note), about, status, date };
  }
  const body = line.replace(BULLET, "");
  const date = DATED.exec(body)?.[1] ?? null;
  const text = plainText(body.replace(DATED, ""));
  return text ? { key: keyOfText(line), text, about: null, status: null, date } : null;
}

/** Each note of a section as one line. What goes on under a point belongs to the point. */
function notesIn(lines: readonly string[]): NotebookNote[] {
  const whole: string[] = [];
  let point = false;
  for (const line of lines) {
    const text = line.trim();
    if (!text || PLACEHOLDER.test(text) || text.startsWith("<!--")) continue;
    const begins = BULLET.test(line) && !/^\s/.test(line);
    if (point && !begins) whole.push(`${whole.pop()} ${text.replace(BULLET, "")}`);
    else whole.push(text);
    point ||= begins;
  }
  return whole.flatMap((line) => noteOf(line) ?? []);
}

/** The notes under each heading. The title at the top is the person's own name, and is left out. */
export function readNotebook(body: string): NotebookPart[] {
  const parts: Array<{ heading: string; lines: string[] }> = [{ heading: "", lines: [] }];
  for (const line of body.split("\n")) {
    const heading = /^##+\s+(.*)$/.exec(line)?.[1];
    if (heading) parts.push({ heading: heading.trim(), lines: [] });
    else if (!/^#\s/.test(line)) parts.at(-1)!.lines.push(line);
  }
  return parts
    .map(({ heading, lines }) => ({ heading, notes: notesIn(lines) }))
    .filter((p) => p.notes.length > 0);
}

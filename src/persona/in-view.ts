/**
 * Whether a line of a person or group file is in the prompt's copy of it.
 *
 * `remember_about_person` answered "appended to <path>" and its description
 * said the note would be in every future conversation with that person. For
 * a file over the prompt's budget neither was so: the copy is cut
 * (`src/model/subject.ts`), and on 2026-12-14 it showed 19 of the 158
 * entries of "What I've Learned" across the eight files over the budget. In
 * six days one conversation made 73 note calls about a task in hand, each
 * answered as if it had been put in view. A tool that says "saved" where the
 * truth is "saved, and not shown" teaches its caller to rely on it.
 *
 * So the receipt says where the note went and whether the copy shows it,
 * worked out by cutting the file the way the prompt does.
 */
import { renderSubject } from "../model/subject.ts";
import { GROUP_READ_HINT, PERSON_READ_HINT } from "../model/system-prompt.ts";

export type InView = {
  /** The file is over the budget, so the prompt's copy is a cut one. */
  cut: boolean;
  /** The line is in the copy. */
  shown: boolean;
  /** Entries of the line's section in the copy, and in the file. */
  sectionShown: number;
  sectionTotal: number;
};

export function lineInView(body: string, line: string, budgetBytes: number, group = false): InView {
  const copy = renderSubject(body.trim(), budgetBytes, group ? GROUP_READ_HINT : PERSON_READ_HINT);
  const cut = copy !== body.trim();
  const heading = headingOf(body, line);
  const inFile = heading ? bulletsUnder(body, heading) : [];
  const inCopy = heading ? bulletsUnder(copy, heading) : [];
  return {
    cut,
    shown: copy.split("\n").includes(line),
    sectionShown: inCopy.length,
    sectionTotal: inFile.length,
  };
}

/**
 * For each section of a file, how many of its entries the prompt's copy
 * shows. The read-out's measure of what is in view
 * (`scripts/memory-readout.ts`).
 */
export function coverageBySection(
  body: string,
  budgetBytes: number,
  group = false,
): { section: string; shown: number; total: number }[] {
  const copy = renderSubject(body.trim(), budgetBytes, group ? GROUP_READ_HINT : PERSON_READ_HINT);
  const out: { section: string; shown: number; total: number }[] = [];
  for (const line of body.split("\n")) {
    if (!/^##\s/.test(line)) continue;
    const heading = line.trim();
    if (out.some((o) => o.section === heading.replace(/^#+\s*/, ""))) continue;
    out.push({
      section: heading.replace(/^#+\s*/, ""),
      shown: bulletsUnder(copy, heading).length,
      total: bulletsUnder(body, heading).length,
    });
  }
  return out;
}

function headingOf(body: string, line: string): string | null {
  let heading: string | null = null;
  for (const l of body.split("\n")) {
    if (/^##\s/.test(l)) heading = l.trim();
    else if (l === line) return heading;
  }
  return null;
}

function bulletsUnder(body: string, heading: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const l of body.split("\n")) {
    if (/^##\s/.test(l)) inside = l.trim() === heading;
    else if (inside && l.startsWith("- ")) out.push(l);
  }
  return out;
}

/** The sentence a tool adds to its receipt about a note saved to the conversation's own file. */
export function inViewSentence(view: InView): string {
  if (!view.cut) {
    return "It is in your notes for this conversation. It fits the next prompt rebuild. The current prompt may still be frozen.";
  }
  if (view.shown) {
    return `It fits the next prompt rebuild. A fresh render includes this entry (${view.sectionShown} of ${view.sectionTotal} in its section). The current prompt may still be frozen.`;
  }
  return `It does not fit the next prompt rebuild. A fresh render omits this entry (${view.sectionShown} of ${view.sectionTotal} in its section). Use \`read_person_file\` to read it.`;
}

/**
 * What `remember_about_person` says about where a note is now. `own` is
 * whether the file is this conversation's own: a person's file is in the
 * prompt of the direct chat with them and of no other conversation.
 */
export function noteReceipt(opts: {
  own: boolean;
  body: string;
  note: string;
  budgetBytes: number;
}): string {
  if (!opts.own) {
    return "That file is in the prompt of your direct chat with them, not of this conversation.";
  }
  const tail = `— ${opts.note.trim()}`;
  const line = opts.body.split("\n").find((l) => l.startsWith("- ") && l.endsWith(tail));
  if (!line) return "";
  return inViewSentence(lineInView(opts.body, line, opts.budgetBytes));
}

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PERSONA_DIR } from "../model/persona.ts";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import { easternDate } from "../util/clock.ts";
import {
  emailAddressesIn,
  phoneNumbersIn,
  withoutContactDetails,
} from "../util/contact-details.ts";

/**
 * What Edmund knows about a SUBJECT, as opposed to about a person.
 *
 * Person files made him specific; nothing made him expert. Endurance-training
 * knowledge was whatever the base model already had plus whatever got searched
 * that morning, and it did not compound: an excellent piece of reasoning about
 * why a psoas that flares with mileage is weak rather than tight taught him
 * nothing he would still have in November, and the next runner starts from
 * scratch. Sixty conversations produced sixty fresh starts instead of a
 * practice.
 *
 * The shape follows ReasoningBank (Google Research, 2025), which stores
 * distilled strategy rather than transcripts and — the part that matters —
 * mines FAILED episodes for pitfalls, not just successes. So an entry records
 * what was tried, whether it worked, and with whom. "Told a runner to drop
 * lifting; ignored every time" is worth more than a citation, because it is
 * the thing an article will never tell you.
 *
 * Deliberately a TOOL rather than a background pass: a note is worth writing
 * when Edmund notices something, and only he is in a position to know that a
 * piece of advice landed or was quietly discarded.
 */

const DOMAINS_DIR = join(PERSONA_DIR, "domains");

/** Kebab-case slug for a subject: "endurance-training", "short-form-content". */
export function domainSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function domainPath(slug: string): string {
  return join(DOMAINS_DIR, `${slug}.md`);
}

export type DomainNote = {
  domain: string;
  /** The lesson, as a claim. "Psoas that flares with mileage is weak, not tight." */
  title: string;
  /** The conditions it holds under — when this applies and when it does not. */
  applies: string;
  /** What was actually observed: what was tried, and what happened. */
  learned: string;
  /** Did it work, get rejected, or is it still open? Failures are the point. */
  outcome: "worked" | "rejected" | "mixed" | "untested";
  /** Who it came from, so a claim built on one person is visible as such. */
  source?: string;
};

const OUTCOME_LABEL: Record<DomainNote["outcome"], string> = {
  worked: "WORKED",
  rejected: "REJECTED",
  mixed: "MIXED",
  untested: "UNTESTED",
};

/**
 * Phone numbers and email addresses identify a person outright.
 *
 * Until 2026-12-04 the test was any run of ten digits and separators, which
 * is also a date. Every one of the 14 lessons it refused in ten days was
 * refused for a date or a time, none for a contact detail, and no lesson
 * written in that time said when anything happened.
 */
export function namesAContact(text: string): boolean {
  return phoneNumbersIn(text).length > 0 || emailAddressesIn(text).length > 0;
}

/** One lesson as it stands in a subject file. */
type Lesson = {
  title: string;
  applies: string;
  learned: string;
  /** WORKED, REJECTED, MIXED or UNTESTED; the line as written when it is none of them. */
  outcome: string;
  /** YYYY-MM-DD, or null for a block with no Recorded line. */
  recorded: string | null;
  /** Lines of the block that belong to no field. */
  loose: string[];
};

export type SubjectFile = {
  /** The subject, from the file's `# ` line. */
  subject: string;
  /** Anything above the first lesson besides the title and the standard note. */
  preamble: string;
  lessons: Lesson[];
};

const FIELD_RE = /^- \*\*(When it applies|What I learned|Outcome|Recorded):\*\*\s*(.*)$/;
/** The two lines `appendDomainNote` puts under a new file's title. */
const STANDARD_NOTE_RE = /^_What I've learned about this subject in practice[^_]*_[ \t]*$/m;

/**
 * Read a subject file into its lessons.
 *
 * Tolerant on purpose: 180 lines in the files of 2026-12-04 continue a "What
 * I learned" onto further lines, one block has no Recorded line and one has a
 * sentence for an outcome, because a file can be edited by hand or by a
 * shell. A block that does not fit the template is still one lesson and
 * keeps its text. The one thing left out is who a lesson came from: the
 * part of an Outcome line after the verdict, and any line that continues it.
 */
export function parseSubjectFile(body: string): SubjectFile {
  const lines = body.split("\n");
  const first = lines.findIndex((l) => l.startsWith("### "));
  const head = (first === -1 ? lines : lines.slice(0, first)).join("\n");
  const subject = head.match(/^#\s+(.+?)\s*$/m)?.[1] ?? "";
  const preamble = head
    .replace(/^#\s+.*$/m, "")
    .replace(STANDARD_NOTE_RE, "")
    .trim();

  const lessons: Lesson[] = [];
  let lesson: Lesson | null = null;
  // The field a line without a label continues.
  let open: "applies" | "learned" | "outcome" | null = null;
  for (const line of first === -1 ? [] : lines.slice(first)) {
    if (line.startsWith("### ")) {
      lesson = {
        title: line.slice(4).trim(),
        applies: "",
        learned: "",
        outcome: "",
        recorded: null,
        loose: [],
      };
      lessons.push(lesson);
      open = null;
      continue;
    }
    if (!lesson || line.trim() === "") continue;
    const field = line.match(FIELD_RE);
    if (!field) {
      if (open === "applies" || open === "learned") lesson[open] += `\n${line.trimEnd()}`;
      else if (open !== "outcome") lesson.loose.push(line.trim());
      continue;
    }
    const value = field[2]!.trim();
    if (field[1] === "When it applies") {
      lesson.applies = value;
      open = "applies";
    } else if (field[1] === "What I learned") {
      lesson.learned = value;
      open = "learned";
    } else if (field[1] === "Outcome") {
      lesson.outcome = value.split(" — ")[0]!.trim();
      open = "outcome";
    } else {
      lesson.recorded = value.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
      open = null;
    }
  }
  return { subject, preamble, lessons };
}

/**
 * A lesson as recall holds it and a turn reads it: what it is about and
 * whether it worked first, then when it applies, then what was learned.
 */
function lessonCard(subject: string, lesson: Lesson): string {
  const about = subject ? `Lesson on ${subject}` : "Lesson";
  return [
    `${about}${lesson.outcome ? ` (${lesson.outcome})` : ""}: ${lesson.title}`,
    ...(lesson.applies ? [`When it applies: ${lesson.applies}`] : []),
    ...(lesson.learned ? [`What I learned: ${lesson.learned}`] : []),
    ...lesson.loose,
  ].join("\n");
}

/**
 * What recall indexes for a subject file: one text for each lesson, in the
 * file's order, so a lesson is found and shown as one piece.
 *
 * Until 2026-12-04 a file went through the chunker, which splits at `##`,
 * and a lesson is a `###`: 229 of 410 lessons were cut across chunks, and of
 * 21 lesson lines that reached a real turn in 30 days, one showed whether the
 * thing had worked and 8 were the file's own header.
 *
 * A phone number or an email address in a lesson is taken out here as well as
 * refused when one is written. A file can be edited without the tool, and 16
 * lessons from before the guard hold one: 14 name a sandbox folder, which is
 * a person's number. Shown whole, a lesson would carry that into any
 * conversation; the file keeps it.
 */
export function lessonCards(body: string): { text: string; recorded: string | null }[] {
  const file = parseSubjectFile(body);
  return [
    ...(file.preamble
      ? [{ text: `Notes on ${file.subject || "a subject"}: ${file.preamble}`, recorded: null }]
      : []),
    ...file.lessons.map((l) => ({ text: lessonCard(file.subject, l), recorded: l.recorded })),
  ].map((card) => ({ ...card, text: withoutContactDetails(card.text) }));
}

/**
 * Append one lesson. Idempotent on the title within a domain, so restating a
 * lesson you are unsure you already recorded is safe. Refuses phone numbers
 * and email addresses: a lesson is about the subject and reaches every
 * conversation through recall.
 */
export function appendDomainNote(note: DomainNote): { path: string; appended: boolean } {
  for (const field of [note.title, note.applies, note.learned, note.source ?? ""]) {
    if (namesAContact(field)) {
      throw new Error(
        "a lesson is about the subject and can surface in any conversation: leave out phone numbers and email addresses, and say who by role",
      );
    }
  }
  const slug = domainSlug(note.domain);
  mkdirSync(DOMAINS_DIR, { recursive: true });
  const path = domainPath(slug);
  const current = existsSync(path)
    ? readFileSync(path, "utf8")
    : [
        `# ${note.domain}`,
        "",
        "_What I've learned about this subject in practice — what worked, what got",
        "rejected, and with whom. Indexed globally, so it surfaces in any conversation._",
        "",
      ].join("\n");

  const title = note.title.trim();
  if (current.includes(`### ${title}`)) return { path, appended: false };

  const block = [
    "",
    `### ${title}`,
    `- **When it applies:** ${note.applies.trim()}`,
    `- **What I learned:** ${note.learned.trim()}`,
    `- **Outcome:** ${OUTCOME_LABEL[note.outcome]}${note.source ? ` — ${note.source.trim()}` : ""}`,
    `- **Recorded:** ${easternDate()}`,
    "",
  ].join("\n");

  atomicWriteFileSync(path, `${current.trimEnd()}\n${block}`);
  return { path, appended: true };
}

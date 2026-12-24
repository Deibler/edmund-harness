/**
 * Give a conversation's older history names.
 *
 * A settled entry is found by its name (`settled.ts`), and everything written
 * before 2026-12-14 has none: verdicts, decisions and things already said sit
 * as prose in Open Items, Shared History and the archive, where only a
 * semantic search that happens to clear its floor will find them. This reads
 * a file's dated notes, live and archived, and asks a model which of them
 * show something closed, as entries with a name.
 *
 * Two things keep it from inventing a past. Every entry cites the date of
 * the note it came from, and is kept only if a note of that day, or the day
 * either side, has every word of the entry's name (`groundedIn`): what is
 * written is the model's sentence, but that the thing was written about, and
 * when, is checked against the file. And an entry already there under the
 * same name is never replaced.
 *
 * The live file gets what its settled section would keep anyway: the newest
 * entries inside the section's age floor, up to its count. The rest go
 * straight to the archive, where they cost the prompt nothing and are shown
 * only when something names them. (The first dry run put every entry of the
 * last 45 days in the live file: 126 lines, about 30 KB, of which the size
 * gate would have moved 96 out again at its next pass.)
 */
import { existsSync, readFileSync } from "node:fs";
import {
  SETTLED_DAYS,
  SETTLED_KEEP_RECENT,
  archivePathFor,
  archiveSectionLines,
} from "./archive.ts";
import {
  SETTLED_STATUSES,
  type SettledEntry,
  type SettledInput,
  allSettled,
  composeSettled,
  parseSettledInputs,
  parseSettledLine,
  settleInFile,
} from "./settled.ts";
import { aboutKey, keyTerms } from "../util/name-match.ts";

const BACKFILL_BATCH_CHARS = 48_000;

export const BACKFILL_PROMPT = `You are reading the dated notes an assistant kept about one conversation,
oldest first. Find what the notes show was CLOSED, so that the assistant never
brings it back as if it were new and never redoes it:

- decided: a choice made (what was chosen, and over what).
- ruled-out: something looked into and found wrong, dead, already known or
  not wanted, and why.
- told: something the assistant pitched, suggested, sent or advised, and how
  it was taken (accepted, turned down, corrected).
- done: a piece of work finished, and where the result is.

Give each as one entry:
  { "status": "decided" | "ruled-out" | "told" | "done",
    "about": "<short name>", "note": "<what was settled, and why>", "date": "YYYY-MM-DD" }

"date" is the date of the note that shows it closed. "about" is the short name
the thing will be called by when it comes up again: two or three words where
they will do, the thing itself, in words that note uses ("harbour crane",
"thai place on 5th", "instant payout fee"). Never the task ("the research"),
not the kind of thing it is ("harbour crane", not "harbour crane lead"), and
never a person's name alone. The entry is found by these words, so a word
nobody will say again loses it. "note" is one or two sentences, at most 280 characters, specific
enough that the assistant will not redo it or offer it again.

One thing per entry: three leads that went nowhere are three entries, each
under its own name, never a list under one.

Be selective. The test for an entry: would the assistant embarrass itself by
raising this again as new, or waste real work redoing it? A correction of
something it said, a suggestion turned down, a lead that went nowhere, a
decision between options, a build that shipped: yes. A reminder that fired, a
routine report, a preference, a fact about the person, anything still open:
no. When a later note reverses an earlier verdict, give only the later one.
Only what a note plainly shows; never infer.

Output ONE valid JSON object and nothing else: { "settled": [ ... ] }
An empty list is a fine answer.`;

export type SourceNote = { date: string; section: string; text: string };

const DATED = /^- \*\*(\d{4}-\d{2}-\d{2})\*\* — (.+)$/;

/**
 * The dated notes to read: every section of the live file but the settled
 * one, and the archive's aged-out sections. Lines the archive holds as
 * superseded or removed were corrected or taken out on purpose, and are
 * left out. Oldest first.
 */
export function sourceNotes(liveBody: string, archiveBody: string): SourceNote[] {
  const out: SourceNote[] = [];
  const seen = new Set<string>();
  const read = (body: string, keep: (heading: string) => string | null) => {
    let section: string | null = null;
    for (const line of body.split("\n")) {
      const h = line.match(/^#{2,}\s+(.+?)\s*$/);
      if (h) {
        section = keep(h[1]!);
        continue;
      }
      if (section === null) continue;
      const m = DATED.exec(line);
      if (!m || parseSettledLine(line) || seen.has(line)) continue;
      seen.add(line);
      out.push({ date: m[1]!, section, text: m[2]! });
    }
  };
  read(archiveBody, (h) => {
    const m = /^(.+?) \(archived \d{4}-\d{2}-\d{2}\)$/.exec(h);
    return m && m[1] !== "Settled" ? m[1]! : null;
  });
  read(liveBody, (h) => (h === "Settled" || h === "Standing Rules" ? null : h));
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** The notes in runs a model can read in one call, none split. */
export function batchNotes(notes: SourceNote[], maxChars = BACKFILL_BATCH_CHARS): SourceNote[][] {
  const out: SourceNote[][] = [];
  let run: SourceNote[] = [];
  let used = 0;
  for (const n of notes) {
    const cost = n.text.length + n.section.length + 20;
    if (run.length > 0 && used + cost > maxChars) {
      out.push(run);
      run = [];
      used = 0;
    }
    run.push(n);
    used += cost;
  }
  if (run.length > 0) out.push(run);
  return out;
}

export function backfillUserPrompt(subject: string, notes: SourceNote[]): string {
  return [
    `CONVERSATION: ${subject}`,
    "",
    "THE NOTES (date, section, note):",
    ...notes.map((n) => `${n.date} [${n.section}] ${n.text}`),
  ].join("\n");
}

export type BackfillEntry = SettledInput & { date: string };

/** The entries in a model's answer that are sound and carry a date. */
export function parseBackfill(raw: string): BackfillEntry[] {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return [];
  let obj: { settled?: unknown };
  try {
    obj = JSON.parse(raw.slice(start, end + 1)) as { settled?: unknown };
  } catch {
    return [];
  }
  const list = Array.isArray(obj.settled) ? obj.settled : [];
  const out: BackfillEntry[] = [];
  for (const x of list) {
    const date = (x as { date?: unknown })?.date;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const [entry] = parseSettledInputs([x]).entries;
    if (entry) out.push({ ...entry, date });
  }
  return out;
}

/**
 * Whether the notes bear an entry out: one note, dated the day the entry
 * cites or the day either side, has every word of the entry's name.
 *
 * Measured on 75 entries proposed from 272 real notes (2026-12-14). Asking
 * for the words close together on the exact day, as the matcher does of
 * arbitrary text, dropped 23, and 21 of those were sound: the words sat
 * further apart in one note, or the note that closed the thing was written
 * past midnight. Two had a word no note used.
 */
export function groundedIn(entry: BackfillEntry, notes: SourceNote[]): boolean {
  const terms = keyTerms(entry.about);
  if (terms.length === 0) return false;
  const at = Date.parse(`${entry.date}T00:00:00Z`);
  return notes.some((n) => {
    if (Math.abs(Date.parse(`${n.date}T00:00:00Z`) - at) > 86_400_000) return false;
    const words = new Set(keyTerms(n.text));
    return terms.every((t) => words.has(t));
  });
}

/** A short name the notes use on this many different days is a topic. */
export const TOPIC_DAYS = 5;

/** On how many different days a conversation's notes use a name. */
export function daysNamed(about: string, notes: SourceNote[]): number {
  const terms = keyTerms(about);
  if (terms.length === 0) return 0;
  const days = new Set<string>();
  for (const n of notes) {
    if (days.has(n.date)) continue;
    const words = new Set(keyTerms(n.text));
    if (terms.every((t) => words.has(t))) days.add(n.date);
  }
  return days.size;
}

/**
 * Whether a name is a topic and not one thing: one or two words that the
 * conversation's own notes use on five or more different days. Such an
 * entry would be shown beside a great deal of ordinary work. Measured on
 * 505 entries made from one conversation's notes (2026-12-14): 340 were
 * named on one day and 8 met this test, among them the names of two of its
 * standing projects.
 */
export function isTopic(about: string, notes: SourceNote[]): boolean {
  return keyTerms(about).length <= 2 && daysNamed(about, notes) >= TOPIC_DAYS;
}

export type Placed = {
  /** For the live file's settled section. */
  live: BackfillEntry[];
  /** For the archive: older than the section's age floor, or past its count. */
  archive: BackfillEntry[];
  /** Dropped: no note of that date names it. */
  ungrounded: BackfillEntry[];
  /** Dropped: the name is settled already, came twice (the newest is kept),
   *  or is another name for a thing settled the same day (`sameThing`). */
  duplicate: BackfillEntry[];
  /** Dropped: the name is a topic, not one thing (`isTopic`). */
  topics: BackfillEntry[];
};

/**
 * Two names for one thing: settled the same day, and one name's words are
 * all in the other's, or three fifths of the words between them are shared.
 * Batches are answered apart, and a file read twice is named twice: of 30
 * entries placed in one live file, five pairs were one thing under two names
 * ("PR 109" and "PR 109 engine merge").
 */
function sameThing(a: BackfillEntry, b: BackfillEntry): boolean {
  if (a.date !== b.date) return false;
  const x = new Set(keyTerms(a.about));
  const y = new Set(keyTerms(b.about));
  if (x.size === 0 || y.size === 0) return false;
  let both = 0;
  for (const t of x) if (y.has(t)) both++;
  if (both === Math.min(x.size, y.size)) return true;
  // "lead 4 video" and "lead 7 video" share most of their words and are two
  // things: a number on each side that the other lacks tells them apart.
  const numbered = (own: Set<string>, other: Set<string>) =>
    [...own].some((t) => !other.has(t) && /\d/.test(t));
  if (numbered(x, y) && numbered(y, x)) return false;
  return both / (x.size + y.size - both) >= 0.6;
}

/** Which of two names for one thing to keep: two or three words first (what
 *  the matcher is built for), then a longer name, then a single word. */
function nameRank(about: string): number {
  const n = keyTerms(about).length;
  return n === 2 || n === 3 ? 0 : n >= 4 ? 1 : 2;
}

/** Sort an answer's entries into where each belongs. */
export function placeBackfill(
  entries: BackfillEntry[],
  notes: SourceNote[],
  existing: SettledEntry[],
  today: string,
  liveDays: number = SETTLED_DAYS,
  liveCount: number = SETTLED_KEEP_RECENT,
): Placed {
  const out: Placed = { live: [], archive: [], ungrounded: [], duplicate: [], topics: [] };
  const taken = new Set(existing.map((e) => aboutKey(e.about)));
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - liveDays * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const room = Math.max(0, liveCount - existing.filter((e) => !e.archived).length);
  const kept: BackfillEntry[] = [];
  // Newest first, so that of two entries under one name the later verdict
  // stays, and so that the live file's room goes to the newest. Within a
  // day, the better name first, so that it is the one kept of a pair.
  const ordered = [...entries].sort((a, b) =>
    a.date !== b.date ? (a.date < b.date ? 1 : -1) : nameRank(a.about) - nameRank(b.about),
  );
  for (const e of ordered) {
    if (!groundedIn(e, notes)) {
      out.ungrounded.push(e);
      continue;
    }
    const key = aboutKey(e.about);
    if (taken.has(key)) {
      out.duplicate.push(e);
      continue;
    }
    if (isTopic(e.about, notes)) {
      out.topics.push(e);
      continue;
    }
    if (kept.some((k) => sameThing(k, e))) {
      out.duplicate.push(e);
      continue;
    }
    kept.push(e);
    taken.add(key);
    (e.date >= cutoff && out.live.length < room ? out.live : out.archive).push(e);
  }
  out.live.reverse();
  out.archive.reverse();
  return out;
}

function backfillLine(e: BackfillEntry): string {
  return `- **${e.date}** — ${composeSettled(e.status, e.about, e.note)}`;
}

/** Write a placement. Returns how many lines went where. */
export function applyBackfill(livePath: string, placed: Placed): { live: number; archived: number } {
  let live = 0;
  for (const e of placed.live) {
    if (settleInFile(livePath, e, e.date, { keepSameStatus: true }).written) live += 1;
  }
  const archived = archiveSectionLines(
    livePath,
    readFileSync(livePath, "utf8"),
    "Settled",
    placed.archive.map(backfillLine),
  );
  return { live, archived };
}

/** Everything a run needs from a file: its notes and what is settled already. */
export function readForBackfill(livePath: string): { notes: SourceNote[]; existing: SettledEntry[] } {
  const live = readFileSync(livePath, "utf8");
  const archivePath = archivePathFor(livePath);
  const archive = existsSync(archivePath) ? readFileSync(archivePath, "utf8") : "";
  return { notes: sourceNotes(live, archive), existing: allSettled(livePath) };
}

/** One line for a person to read: what an entry would say. */
export function describeEntry(e: BackfillEntry): string {
  return `${e.date} [${SETTLED_STATUSES[e.status]}] ${e.about}: ${e.note}`;
}

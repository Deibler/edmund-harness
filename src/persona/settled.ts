/**
 * What is settled in a conversation: decided, ruled out, already told, done.
 *
 * A conversation's notes had places for who someone is, how to talk to them,
 * what was learned, what happened and what is open. Nothing held what was
 * CLOSED, so a verdict was written wherever it fit and fell out of view with
 * the rest. In the week of 2026-12-07 one lead in a long hunt was ruled out
 * and pitched again twice: the note saying "never re-pitch" sat in Open Items,
 * below the cut of the prompt's copy, and the conversation that held the
 * verdict was compacted 58 times that week. The same shape outside that
 * hunt: advice given, corrected and given again two months later.
 *
 * A settled entry is one line under `## Settled` in the conversation's own
 * file (a person's in a direct chat, the group's in a group):
 *
 *   - **2026-12-09** — [ruled out] harbour crane: it is the fishing quest's prop, not a lead.
 *
 * The status says what kind of closed it is, and `about` is the short name
 * the thing goes by. The name is what makes an entry findable without anyone
 * asking for it: when those words turn up in a tool's result or in a message
 * about to go out, the entry is put beside them (`matchSettled`). Matching on
 * the name against a short list, not on similarity against everything said:
 * 22 to 32% of one conversation's replies a week were within 0.85 cosine of
 * an older one, nearly all of them routine.
 *
 * Settling the same `about` again replaces the earlier entry, so a verdict
 * that changes is one line, not two that disagree.
 */
import { existsSync, readFileSync } from "node:fs";
import { groupFilePath, personFilePath } from "../model/persona.ts";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import { easternDate } from "../util/clock.ts";
import { archivePathFor, archiveSupersededLines } from "./archive.ts";
import { ensurePersonFile } from "./ensure.ts";
import { ensureGroupFile } from "./groups.ts";

const SETTLED_HEADING = "## Settled";

/** The kinds of closed. The slug is what a tool call or the maintainer names;
 *  the label is what the line shows. */
export const SETTLED_STATUSES = {
  decided: "decided",
  "ruled-out": "ruled out",
  told: "told",
  done: "done",
} as const;
export type SettledStatus = keyof typeof SETTLED_STATUSES;

export const ABOUT_MAX_CHARS = 60;
export const SETTLED_NOTE_MAX_CHARS = 280;

export type SettledEntry = {
  date: string;
  status: SettledStatus;
  about: string;
  note: string;
  /** The line as it stands in the file. */
  line: string;
  /** Moved out of the live file by age; it still holds. */
  archived: boolean;
};

export type SettledSubject =
  | { kind: "person"; handle: string; displayName: string | null }
  | { kind: "group"; chatGuid: string; displayName: string | null };

const LABEL_TO_STATUS = new Map<string, SettledStatus>(
  Object.entries(SETTLED_STATUSES).map(([slug, label]) => [label, slug as SettledStatus]),
);
const LINE_RE = /^- \*\*(\d{4}-\d{2}-\d{2})\*\* — \[([a-z ]+)\] ([^:\n]{2,80}): (.+)$/;

/** What is wrong with an entry's parts, as a sentence the caller can show; null when sound. */
export function settledProblem(about: string, note: string): string | null {
  const a = about.trim();
  const n = note.trim();
  if (a.length < 2) return "about is empty: give the short name this goes by";
  if (a.length > ABOUT_MAX_CHARS)
    return `about is ${a.length} characters (limit ${ABOUT_MAX_CHARS}): it is a short name, the detail goes in note`;
  if (/[:\n[\]]/.test(a)) return "about cannot hold a colon, a bracket or a line break";
  if (keyTerms(a).length === 0)
    return "about has no word to match on: name the thing itself, in the words it will be called by";
  if (!n) return "note is empty: say what was settled and why";
  if (n.length > SETTLED_NOTE_MAX_CHARS)
    return `note is ${n.length} characters (limit ${SETTLED_NOTE_MAX_CHARS}): one or two sentences`;
  if (/\n/.test(n)) return "note is one line";
  return null;
}

/** The text of an entry after its date: `[ruled out] harbour crane: it is …`. */
export function composeSettled(status: SettledStatus, about: string, note: string): string {
  return `[${SETTLED_STATUSES[status]}] ${about.trim()}: ${note.trim()}`;
}

export function parseSettledLine(line: string, archived = false): SettledEntry | null {
  const m = LINE_RE.exec(line.trimEnd());
  if (!m) return null;
  const status = LABEL_TO_STATUS.get(m[2]!);
  if (!status) return null;
  return { date: m[1]!, status, about: m[3]!.trim(), note: m[4]!.trim(), line, archived };
}

/** The entries under `## Settled` in a live file, in file order (oldest first). */
export function readSettled(body: string): SettledEntry[] {
  const out: SettledEntry[] = [];
  let inside = false;
  for (const line of body.split("\n")) {
    if (/^##\s/.test(line)) {
      inside = line.trim() === SETTLED_HEADING;
      continue;
    }
    if (!inside) continue;
    const entry = parseSettledLine(line);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * The entries the size gate moved to a file's archive. Only those: a line
 * archived as superseded was replaced or retracted, and must not come back.
 */
export function readArchivedSettled(archiveBody: string): SettledEntry[] {
  const out: SettledEntry[] = [];
  let inside = false;
  for (const line of archiveBody.split("\n")) {
    if (/^##\s/.test(line)) {
      inside = /^##\s+Settled \(archived \d{4}-\d{2}-\d{2}\)\s*$/.test(line);
      continue;
    }
    if (!inside) continue;
    const entry = parseSettledLine(line, true);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * Everything settled for a file, newest first: the live section, then what
 * aged into the archive, less any archived entry a live one has replaced.
 */
export function allSettled(livePath: string): SettledEntry[] {
  const live = existsSync(livePath) ? readSettled(readFileSync(livePath, "utf8")) : [];
  const archivePath = archivePathFor(livePath);
  const archived = existsSync(archivePath)
    ? readArchivedSettled(readFileSync(archivePath, "utf8"))
    : [];
  const liveKeys = new Set(live.map((e) => aboutKey(e.about)));
  const byKey = new Map<string, SettledEntry>();
  // Later lines of an append-only archive are newer, and win.
  for (const e of archived) if (!liveKeys.has(aboutKey(e.about))) byKey.set(aboutKey(e.about), e);
  return [...live, ...byKey.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
}

export function subjectFilePath(subject: SettledSubject): string {
  return subject.kind === "person"
    ? personFilePath(subject.handle)
    : groupFilePath(subject.chatGuid);
}

export type SettleResult = {
  path: string;
  entry: SettledEntry;
  /** The entry this one took the place of, if the name was already settled. */
  replaced: SettledEntry | null;
  /** False when the same line was already there. */
  written: boolean;
};

/**
 * Write one entry to a conversation's file. An entry already there under the
 * same name is taken out first and kept in the archive as superseded, so the
 * file says one thing about each name.
 */
export function settle(
  subject: SettledSubject,
  input: SettledInput,
  opts: { keepSameStatus?: boolean } = {},
): SettleResult {
  const path =
    subject.kind === "person"
      ? ensurePersonFile(subject.handle, subject.displayName)
      : ensureGroupFile(subject.chatGuid, subject.displayName);
  if (!path) throw new Error("no file for this conversation");
  return settleInFile(path, input, easternDate(), opts);
}

/**
 * The sound entries in a list a model wrote (the maintainer's "settled",
 * the backfill's answer); the rest are dropped, with why.
 */
export function parseSettledInputs(raw: unknown): { entries: SettledInput[]; dropped: string[] } {
  const entries: SettledInput[] = [];
  const dropped: string[] = [];
  for (const x of Array.isArray(raw) ? raw : []) {
    if (!x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const status = typeof o.status === "string" ? o.status.trim().replace(/[ _]/g, "-") : "";
    const about = typeof o.about === "string" ? o.about.trim() : "";
    const note = typeof o.note === "string" ? o.note.replace(/\s+/g, " ").trim() : "";
    if (!Object.hasOwn(SETTLED_STATUSES, status)) {
      dropped.push(`unknown status "${status}"`);
      continue;
    }
    const problem = settledProblem(about, note);
    if (problem) {
      dropped.push(problem);
      continue;
    }
    entries.push({ status: status as SettledStatus, about, note });
  }
  return { entries, dropped };
}

export type SettledInput = { status: SettledStatus; about: string; note: string };

/**
 * `settle`, on a file that exists. With `keepSameStatus`, an entry already
 * there under the same name and status is left as it is: the maintainer
 * reads a conversation after the fact, and must not put its wording in
 * place of what the assistant wrote when the thing closed.
 */
export function settleInFile(
  path: string,
  input: SettledInput,
  date: string = easternDate(),
  opts: { keepSameStatus?: boolean } = {},
): SettleResult {
  const problem = settledProblem(input.about, input.note);
  if (problem) throw new Error(problem);
  const text = composeSettled(input.status, input.about, input.note);
  let body = readFileSync(path, "utf8");
  const key = aboutKey(input.about);
  const earlier = readSettled(body).filter((e) => aboutKey(e.about) === key);
  const same =
    earlier.find((e) => composeSettled(e.status, e.about, e.note) === text) ??
    (opts.keepSameStatus ? earlier.find((e) => e.status === input.status) : undefined);
  if (same) return { path, entry: same, replaced: null, written: false };
  if (earlier.length > 0) {
    const gone = new Set(earlier.map((e) => e.line));
    archiveSupersededLines(path, body, [...gone]);
    body = body
      .split("\n")
      .filter((l) => !gone.has(l))
      .join("\n");
  }
  const line = `- **${date}** — ${text}`;
  atomicWriteFileSync(path, insertSettledLine(withSettledSection(body), line));
  const entry = parseSettledLine(line);
  if (!entry) throw new Error("the entry does not read back");
  return { path, entry, replaced: earlier.at(-1) ?? null, written: true };
}

/** The body with `line` as the last entry under `## Settled`, which it has. */
function insertSettledLine(body: string, line: string): string {
  const lines = body.split("\n");
  const at = lines.findIndex((l) => l.trim() === SETTLED_HEADING);
  let end = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
  if (end === -1) end = lines.length;
  let insertAt = end;
  while (insertAt - 1 > at && lines[insertAt - 1]!.trim() === "") insertAt--;
  const before = lines.slice(0, insertAt);
  if (insertAt === at + 1) before.push("");
  const after = lines.slice(insertAt);
  if (after.length === 0 || after[0]!.trim() !== "") after.unshift("");
  return [...before, line, ...after].join("\n");
}

/**
 * The body with a `## Settled` section, placed straight after the operating
 * principles (or above the first section when there are none), where it is
 * read before the history. A file that has one comes back unchanged.
 */
export function withSettledSection(body: string): string {
  const lines = body.split("\n");
  if (lines.some((l) => l.trim() === SETTLED_HEADING)) return body;
  const principles = lines.findIndex((l) => l.trim() === "## Operating Principles");
  let at = lines.findIndex((l, i) => i > principles && /^##\s/.test(l));
  if (at === -1) at = lines.length;
  const before = lines.slice(0, at);
  while (before.length > 0 && before.at(-1)!.trim() === "") before.pop();
  const after = lines.slice(at);
  return [...before, "", SETTLED_HEADING, "", ...after].join("\n");
}

// ───────────────────────────── matching ─────────────────────────────

const STOP = new Set(
  (
    "a an the and or of to in on for with by at from as is are was were be been it its this that " +
    "these those not no my your his her their our me you he she they we them him us do does did " +
    "done have has had will would can could should may might must about into over under again " +
    "more most very just also than then when what which who how why all any some each other own " +
    "same so too only out up off new old one two " +
    // What an apostrophe leaves behind: it's, don't, I'd, we'll, they're, I've, I'm.
    "i s t d ll re ve m"
  ).split(" "),
);

/** Lowercase, with identifier separators opened up, so `prop_dead_crane01` reads as words. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[_\-./\\]+/g, " ")
    // `crane01` is a name and a number; `5th` and `3d` are one word.
    .replace(/([a-z])(\d)/g, "$1 $2");
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("es") && /(s|x|z|ch|sh)es$/.test(word))
    return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/**
 * The words of a name that carry it: no stop words, stemmed. A single
 * character counts ("plan b", "phase 2"): dropping those made every numbered
 * thing one name.
 */
export function keyTerms(about: string): string[] {
  const words = normalize(about).match(/[a-z0-9]+/g) ?? [];
  return [...new Set(words.filter((w) => !STOP.has(w)).map(stem))];
}

/** Two names are the same thing when their key terms are. */
export function aboutKey(about: string): string {
  return keyTerms(about).sort().join(" ");
}

/** How far apart, in words, the terms of a several-word name may sit. */
const MATCH_WINDOW_WORDS = 12;
/** A name of this many key terms or more is named by all but one of them. */
const LONG_NAME_TERMS = 4;

/** How many of a name's key terms a text has to have, close together, to name it. */
export function termsNeeded(terms: number): number {
  return terms >= LONG_NAME_TERMS ? terms - 1 : terms;
}

/**
 * The entries a text names: the key terms of the entry's name present within
 * a dozen words of each other. Every term for a name of up to three; all but
 * one for a longer name, because names written by a model run long and their
 * last word is often the kind of thing it is ("… video", "… fix"), which a
 * later mention leaves out. Newest entry first.
 *
 * Replayed on 2026-12-14 over two weeks of one conversation (437 tool calls,
 * 299 incoming messages) with 296 entries made from its older notes: a note
 * on 8 calls and 4 messages, about one in a hundred, each about the thing
 * the entry settled. With every term required of every name it was 6 and 4.
 */
export function matchSettled(entries: SettledEntry[], text: string): SettledEntry[] {
  if (entries.length === 0 || !text) return [];
  const words = (normalize(text).match(/[a-z0-9]+/g) ?? []).map(stem);
  if (words.length === 0) return [];
  const positions = new Map<string, number[]>();
  for (const [i, w] of words.entries()) {
    const list = positions.get(w);
    if (list) list.push(i);
    else positions.set(w, [i]);
  }
  const hits: SettledEntry[] = [];
  for (const entry of entries) {
    const terms = keyTerms(entry.about);
    if (terms.length === 0) continue;
    const need = termsNeeded(terms.length);
    const found = terms.filter((t) => positions.has(t));
    if (found.length < need) continue;
    if (need === 1 || closeTogether(found, positions, need, MATCH_WINDOW_WORDS)) hits.push(entry);
  }
  return hits.sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** Whether some stretch of `span` words holds `need` different terms. */
function closeTogether(
  terms: string[],
  positions: Map<string, number[]>,
  need: number,
  span: number,
): boolean {
  const marks: [number, number][] = [];
  for (const [t, term] of terms.entries()) for (const at of positions.get(term)!) marks.push([at, t]);
  marks.sort((a, b) => a[0] - b[0]);
  const inWindow = new Array<number>(terms.length).fill(0);
  let distinct = 0;
  let from = 0;
  for (const [at, t] of marks) {
    if (inWindow[t]! === 0) distinct += 1;
    inWindow[t]! += 1;
    while (at - marks[from]![0] > span) {
      const gone = marks[from]![1];
      inWindow[gone]! -= 1;
      if (inWindow[gone] === 0) distinct -= 1;
      from += 1;
    }
    if (distinct >= need) return true;
  }
  return false;
}

/** One entry as it is shown beside a result or after a compaction. */
export function settledLine(entry: SettledEntry): string {
  return `- ${entry.date} [${SETTLED_STATUSES[entry.status]}] ${entry.about}: ${entry.note}`;
}

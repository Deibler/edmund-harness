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
import { archiveProvenance } from "../model/archive-lines.ts";
import { groupFilePath, personFilePath } from "../model/persona.ts";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import { easternDate } from "../util/clock.ts";
import { aboutKey, keyTerms, matchNamed } from "../util/name-match.ts";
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
  const { revoked } = archiveProvenance(archiveBody);
  let inside = false;
  for (const line of archiveBody.split("\n")) {
    if (/^##\s/.test(line)) {
      inside = /^##\s+Settled \(archived \d{4}-\d{2}-\d{2}\)\s*$/.test(line);
      continue;
    }
    if (!inside || revoked.has(line.trim())) continue;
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
    const replaces = typeof o.replaces === "string" ? o.replaces.trim() : "";
    entries.push({
      status: status as SettledStatus,
      about,
      note,
      ...(replaces ? { replaces } : {}),
    });
  }
  return { entries, dropped };
}

export type SettledInput = {
  status: SettledStatus;
  about: string;
  note: string;
  /** Exact dated line explicitly corrected by a later exchange. */
  replaces?: string;
};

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
  // A maintainer may override its paraphrase guard only for the exact
  // revision it read. A concurrent correction or removal wins.
  if (input.replaces && !earlier.some((e) => e.line === input.replaces)) {
    throw new Error("the settled entry to correct has changed");
  }
  const same =
    earlier.find((e) => composeSettled(e.status, e.about, e.note) === text) ??
    (opts.keepSameStatus && !input.replaces
      ? earlier.find((e) => e.status === input.status)
      : undefined);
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

/** The entries a text names (`matchNamed`), the newest first. */
export function matchSettled(entries: SettledEntry[], text: string): SettledEntry[] {
  return matchNamed(entries, (e) => e.about, text).sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** One entry as it is shown beside a result or after a compaction. */
export function settledLine(entry: SettledEntry): string {
  return `- ${entry.date} [${SETTLED_STATUSES[entry.status]}] ${entry.about}: ${entry.note}`;
}

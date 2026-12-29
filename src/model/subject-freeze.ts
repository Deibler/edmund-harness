/**
 * The subject text a conversation's prompt carries, held still while the
 * prompt cache is alive.
 *
 * The person or group file sits near the top of the system prompt, ahead of
 * the whole conversation, and the prompt is rebuilt at every worker start,
 * resume included. The file changes all day (the maintainer, the archiver,
 * `remember_about_person`), so a worker started inside the cache's hour
 * found a changed file and wrote the whole conversation to the cache again.
 *
 * So each conversation keeps the text its prompt was built with
 * (`data/state/subject-snapshots/`), and a start reuses it unless:
 *   - a line the model was shown is gone and nothing says why ("forget
 *     that", a hand edit), or more changed than can be told: refreshed at
 *     once, warm worker or not;
 *   - something it was shown was replaced, and the harness has just compacted
 *     the conversation: most of the cache is written again anyway;
 *   - no warm worker is left and the cache is cold anyway: the conversation
 *     was idle 55 minutes, the text is six hours old, or the shared persona
 *     changed.
 * What was replaced since is told in the turn's envelope, once
 * (`subject-changes.ts`), and again after every compaction
 * (`src/persona/after-compaction.ts`). What was added goes there too, each
 * line once, at most 1 KB. A warm worker gets it the same way, so a
 * note written from another chat reaches it without a restart.
 *
 * The kept text's hash is part of the worker's rebind key: a refresh is the
 * one change that has to replace a warm worker.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { archiveProvenance } from "./archive-lines.ts";
import {
  type Line,
  canBeTold,
  changesBlock,
  contentLines,
  promptChanges,
} from "./subject-changes.ts";
import { renderSubject } from "./subject.ts";

export const FREEZE_IDLE_MS = 55 * 60_000;
export const FREEZE_MAX_AGE_MS = 6 * 60 * 60_000;
export const NOTES_BLOCK_BYTES = 1024;

type Snapshot = {
  v: 1;
  /** What the prompt carries. */
  text: string;
  hash: string;
  budget: number;
  /** Hashes of the file's lines when the text was taken. */
  fileLines: string[];
  takenAtMs: number;
  lastTurnMs: number;
  /** Additions already processed, including the overflow counted in the footer. */
  shown: string[];
  /** Only the additions that actually fit in an envelope. */
  enveloped?: string[];
  /** What has been told of the changes: which part of the prompt, and as what. */
  told?: { id: string; text: string }[];
  /** The harness compacted the conversation since its last turn. */
  compacted?: boolean;
};

export type SubjectForTurn = {
  text: string;
  hash: string;
  mode: "frozen" | "rendered";
  /** Why it was rendered; null when frozen. */
  reason:
    | "first"
    | "populated"
    | "removed"
    | "compacted"
    | "idle"
    | "age"
    | "persona"
    | "budget"
    | null;
  ageMin: number;
  /** For the top of the turn's envelope, or null. */
  notesBlock: string | null;
  /** How many changes to what the prompt says are in that block. */
  changesTold: number;
  /** For recall previews, what an earlier envelope still contributes. */
  previousNotes?: string[];
};

export function subjectForTurn(opts: {
  snapshotPath: string;
  /** The live file, or "" when there is none. */
  liveBody: string;
  /** The live file's path, to tell a line moved to its archive from one removed. */
  livePath: string | null;
  budgetBytes: number;
  readHint: string;
  /** A worker for this conversation is running and keeps its prompt. */
  warm: boolean;
  /** The shared persona (SOUL, IDENTITY, …) changed since this conversation last ran. */
  personaChanged: boolean;
  now?: number;
  /** Recall can check coverage without consuming a turn or its one-time notes. */
  preview?: boolean;
  resumedSinceMs?: number;
}): SubjectForTurn {
  const now = opts.now ?? Date.now();
  const snap = readSnapshot(opts.snapshotPath);
  const live = contentLines(opts.liveBody);
  const { unexplained, changes } = changesFor(snap, live, opts.livePath);
  const told = new Map(snap?.told?.map((t) => [t.id, t.text]));
  // Told that something was replaced, and now the old wording is back.
  const ids = new Set(changes.map((c) => hashOf(c.id)));
  const undone = [...told.keys()].some((id) => !ids.has(id));

  let reason: SubjectForTurn["reason"] = null;
  if (!snap) reason = "first";
  else if (!snap.text && opts.liveBody) reason = "populated";
  else if (snap.budget !== opts.budgetBytes) reason = "budget";
  else if (unexplained || undone || !canBeTold(changes)) reason = "removed";
  else if (snap.compacted && changes.length > 0) reason = "compacted";
  else if (!opts.warm && now - snap.lastTurnMs >= FREEZE_IDLE_MS) reason = "idle";
  else if (!opts.warm && now - snap.takenAtMs >= FREEZE_MAX_AGE_MS) reason = "age";
  else if (!opts.warm && opts.personaChanged) reason = "persona";

  if (reason !== null || !snap) {
    const text = opts.liveBody ? renderSubject(opts.liveBody, opts.budgetBytes, opts.readHint) : "";
    const next: Snapshot = {
      v: 1,
      text,
      hash: hashOf(text),
      budget: opts.budgetBytes,
      fileLines: [...new Set(live.map((l) => hashOf(l.text)))],
      takenAtMs: now,
      lastTurnMs: now,
      shown: [],
    };
    if (!opts.preview) writeSnapshot(opts.snapshotPath, next);
    return {
      text,
      hash: next.hash,
      mode: "rendered",
      reason,
      ageMin: 0,
      notesBlock: null,
      changesTold: 0,
    };
  }

  const news = changes.filter((c) => told.get(hashOf(c.id)) !== hashOf(c.text));
  const inChanges = new Set(changes.flatMap((c) => c.lines));
  const known = new Set([...snap.fileLines, ...snap.shown]);
  const added = live.filter((l) => !known.has(hashOf(l.text)) && !inChanges.has(l.text));
  const additions = added.length > 0 ? notesBlockFor(added, opts.readHint) : null;
  const notesBlock = [changesBlock(news), additions].filter(Boolean).join("\n\n") || null;
  // A removed addition can be reinstated later. Do not treat its old
  // envelope as evidence that the current decision has already been seen.
  const liveHashes = new Set(live.map((line) => hashOf(line.text)));
  const prior = new Set(snap.enveloped?.filter((hash) => liveHashes.has(hash)));
  const previousNotes =
    opts.preview && opts.resumedSinceMs !== undefined && opts.resumedSinceMs <= snap.takenAtMs
      ? live.filter((l) => prior.has(hashOf(l.text))).map((l) => l.text)
      : undefined;
  if (!opts.preview) {
    const included = new Set(notesBlock?.split("\n"));
    for (const line of live) if (included.has(line.text)) prior.add(hashOf(line.text));
    const { compacted: _, ...kept } = snap;
    writeSnapshot(opts.snapshotPath, {
      ...kept,
      lastTurnMs: now,
      shown: [
        ...snap.shown.filter((hash) => liveHashes.has(hash)),
        ...new Set([...added.map((l) => l.text), ...inChanges].map(hashOf)),
      ],
      enveloped: [...prior],
      told: changes.map((c) => ({ id: hashOf(c.id), text: hashOf(c.text) })),
    });
  }
  return {
    ...(previousNotes ? { previousNotes } : {}),
    text: snap.text,
    hash: snap.hash,
    mode: "frozen",
    reason: null,
    ageMin: Math.round((now - snap.takenAtMs) / 60_000),
    notesBlock,
    changesTold: news.length,
  };
}

/** The harness has compacted this conversation between two turns: if the
 *  prompt's text is out of date, its next turn is the cheap time to write it again. */
export function markSubjectCompacted(snapshotPath: string): void {
  const snap = readSnapshot(snapshotPath);
  if (snap) writeSnapshot(snapshotPath, { ...snap, compacted: true });
}

/**
 * What the file says that the conversation's prompt does not: what was
 * replaced, and the lines added since, whether or not an envelope has shown
 * them, oldest first. Each was shown
 * once, in a turn's envelope, and a compaction takes that turn away: until
 * 2026-12-14 a note written during a long working session was in view for
 * one turn and then only in whatever the summary kept of it. Null when the
 * conversation has no kept text yet.
 */
export function sincePrompt(
  snapshotPath: string,
  liveBody: string,
  livePath: string,
): { changed: string | null; added: Line[] } | null {
  const snap = readSnapshot(snapshotPath);
  if (!snap) return null;
  const live = contentLines(liveBody);
  const known = new Set(snap.fileLines);
  const { changes } = changesFor(snap, live, livePath);
  const inChanges = new Set(changes.flatMap((c) => c.lines));
  return {
    changed: canBeTold(changes) ? changesBlock(changes) : null,
    added: live.filter((l) => !known.has(hashOf(l.text)) && !inChanges.has(l.text)),
  };
}

/** Exact lines visible in the conversation's kept prompt or its additions.
 * Neither fileLines nor shown proves visibility: both include overflow.
 * After compaction only the kept prompt is guaranteed to remain. */
export function subjectCoverage(
  snapshotPath: string,
  compactedAtMs: number,
): (line: string) => boolean {
  const snap = readSnapshot(snapshotPath);
  if (!snap) return () => false;
  const kept = new Set(snap.text.split("\n").map((line) => line.trim()));
  const added = new Set(compactedAtMs <= snap.takenAtMs ? snap.enveloped : []);
  return (line) => kept.has(line.trim()) || added.has(hashOf(line.trim()));
}

/** Where a conversation's kept text lives. */
export function snapshotPathFor(dataDir: string, sessionKey: string): string {
  const safe = sessionKey.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
  return join(
    dataDir,
    "state",
    "subject-snapshots",
    `${safe}-${hashOf(sessionKey).slice(0, 8)}.json`,
  );
}

/**
 * Where the archiver moves lines out of a live file. The same rule as
 * `archivePathFor` in `src/persona/archive.ts`, which this layer cannot
 * import; `tests/subject-freeze.test.ts` holds the two together.
 */
export function archivePathOf(livePath: string): string {
  return join(dirname(livePath), "archive", basename(livePath));
}

function changesFor(snap: Snapshot | null, live: Line[], livePath: string | null) {
  return promptChanges(snap?.text ?? "", live, () => archiveOf(livePath));
}

function archiveOf(livePath: string | null): { kept: Set<string>; revoked: Set<string> } {
  try {
    return archiveProvenance(readFileSync(archivePathOf(livePath ?? ""), "utf8"));
  } catch {
    return { kept: new Set(), revoked: new Set() };
  }
}

function notesBlockFor(added: Line[], readHint: string): string {
  const head = "New in your notes since this conversation's prompt was written (each shown once):";
  const parts: string[] = [head];
  let used = Buffer.byteLength(head, "utf8");
  let section = "";
  let shown = 0;
  // Newest last in the file, so the newest are kept when there is no room.
  const newestFirst = [...added].reverse();
  const fits: Line[] = [];
  for (const line of newestFirst) {
    const cost = Buffer.byteLength(line.text, "utf8") + Buffer.byteLength(line.section, "utf8") + 4;
    if (used + cost > NOTES_BLOCK_BYTES - 80) break;
    used += cost;
    fits.push(line);
  }
  for (const line of fits.reverse()) {
    if (line.section !== section) {
      section = line.section;
      parts.push(`${section || "Notes"}:`);
    }
    parts.push(line.text);
    shown += 1;
  }
  const left = added.length - shown;
  if (left > 0) parts.push(`(${left} more not shown here. ${readHint})`);
  return parts.join("\n");
}

function readSnapshot(path: string): Snapshot | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
    return parsed.v === 1 && typeof parsed.text === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function writeSnapshot(path: string, snap: Snapshot): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(snap), { mode: 0o600 });
  renameSync(tmp, path);
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

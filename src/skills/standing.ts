import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import type { UsageEvent } from "./usage.ts";

/**
 * Where a conversation stands with a skill: whether the skill's current text
 * is in front of it.
 *
 * A read used to be the end of what the harness knew. Measured 2026-11-30
 * over the 71 chat and skill pairs on record: 68 of the last reads were from
 * before that chat's memory last restarted, so the text was gone and the
 * chat was working from a summary's memory of it; and in 41 a file of the
 * skill had changed since the read. That day two chats made 15 print slices
 * and neither had the printing skill in front of it, one of them two minutes
 * after a compaction.
 *
 * So a read counts only while it holds: it was of the text the skill has
 * now, and it came after the conversation's memory last restarted.
 */

export type Standing =
  /** No read on record. The usage log is pruned, so this is "not lately" as well as "never". */
  | { state: "never" }
  /** Read, and the skill has been changed since. */
  | { state: "changed"; readMs: number; sinceMs: number }
  /** Read as it is now, but before the conversation's memory restarted: the text is gone. */
  | { state: "lapsed"; readMs: number }
  /** Read as it is now, and still in the conversation. */
  | { state: "current"; readMs: number };

export function skillStanding(input: {
  /** Reads from the usage log; any conversations and skills, they are filtered here. */
  events: readonly UsageEvent[];
  freshRun?: string;
  session: string;
  skill: string;
  /** The skill's text on disk, and since when it has been that (`versionSince`). */
  current: { v: string; sinceMs: number };
  /** When the conversation's memory last restarted: a compaction or a new conversation. 0 for never. */
  restartMs: number;
}): Standing {
  let last: UsageEvent | null = null;
  for (const e of input.events) {
    if (e.freshRun !== input.freshRun || e.session !== input.session || e.skill !== input.skill)
      continue;
    if (!last || e.at_ms >= last.at_ms) last = e;
  }
  if (!last) return { state: "never" };
  // A read from before versions were recorded carries only its time.
  const changed = last.v ? last.v !== input.current.v : last.at_ms < input.current.sinceMs;
  if (changed) return { state: "changed", readMs: last.at_ms, sinceMs: input.current.sinceMs };
  if (last.at_ms < input.restartMs) return { state: "lapsed", readMs: last.at_ms };
  return { state: "current", readMs: last.at_ms };
}

const day = (ms: number) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/**
 * One line for the model, or null when the skill is in front of it. Each is
 * a fact and the call that acts on it: whether the skill is worth reading
 * again for what it is doing is the model's to decide (a skill's text runs
 * to thousands of tokens).
 */
export function standingNote(
  skill: string,
  standing: Standing,
  retentionDays: number,
): string | null {
  const read = `read_skill('${skill}')`;
  switch (standing.state) {
    case "current":
      return null;
    case "never":
      return `[skill] The \`${skill}\` skill is the playbook for this tool, and this conversation has not read it in the last ${retentionDays} days: ${read}.`;
    case "changed":
      return `[skill] The \`${skill}\` skill has changed (${day(standing.sinceMs)}) since this conversation last read it (${day(standing.readMs)}), so what you remember of it may be out of date: ${read}.`;
    case "lapsed":
      return `[skill] This conversation last read the \`${skill}\` skill on ${day(standing.readMs)}, before its memory was last compacted, so the skill's text is no longer in front of you: ${read} brings it back.`;
  }
}

/**
 * Which conversations have been given a note, so a note is given once.
 *
 * Kept apart from the usage log on purpose: every line there counts as a
 * read, and a curated skill is retired on that count. A note is not a read.
 * Append-only for the same reason the usage log is.
 */
type Told = { session: string; skill: string; v: string; at_ms: number };

function toldPath(dataDir: string): string {
  return join(dataDir, "state", "skill-notes.jsonl");
}

function readTold(dataDir: string): Told[] {
  const p = toldPath(dataDir);
  if (!existsSync(p)) return [];
  const out: Told[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const t = JSON.parse(line) as Told;
      if (
        typeof t.session === "string" &&
        typeof t.skill === "string" &&
        typeof t.at_ms === "number"
      )
        out.push(t);
    } catch {
      // A torn line from a crashed append. Skip it, keep the rest.
    }
  }
  return out;
}

/**
 * Whether this conversation has already been told about this text of the
 * skill since its memory last restarted. A note from before a compaction is
 * gone with everything else from before it.
 */
export function wasTold(
  dataDir: string,
  session: string,
  skill: string,
  v: string,
  restartMs: number,
): boolean {
  try {
    return readTold(dataDir).some(
      (t) => t.session === session && t.skill === skill && t.v === v && t.at_ms >= restartMs,
    );
  } catch {
    // Unreadable: say it was told. A missing note costs less than one on every call.
    return true;
  }
}

/**
 * Write down that a note is being given. False when it could not be written:
 * a note that cannot be remembered must not be given, or it is given on
 * every call from then on.
 */
export function recordTold(
  dataDir: string,
  session: string,
  skill: string,
  v: string,
  now = Date.now(),
): boolean {
  try {
    const p = toldPath(dataDir);
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, `${JSON.stringify({ session, skill, v, at_ms: now } satisfies Told)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Drop notes older than `keepDays`. Called from the lifecycle pass, the one place with a single writer. */
export function pruneTold(dataDir: string, keepDays: number, now = Date.now()): number {
  const p = toldPath(dataDir);
  if (!existsSync(p)) return 0;
  const cutoff = now - keepDays * 86_400_000;
  const kept = readTold(dataDir).filter((t) => t.at_ms >= cutoff);
  atomicWriteFileSync(p, kept.map((t) => `${JSON.stringify(t)}\n`).join(""), {
    maxBytes: Number.POSITIVE_INFINITY,
  });
  return kept.length;
}

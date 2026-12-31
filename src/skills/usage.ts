/**
 * Skill usage log — the record of which skills actually got read, and where.
 *
 * Nothing in the harness recorded this before, which is why the question
 * "does this skill help?" had no answer better than an opinion. It is written
 * from `read_skill`, i.e. from the MCP subprocess, and there can be several of
 * those at once (one per live conversation). So this is an append-only JSONL
 * file, one short line per read, never a read-modify-write of a shared blob:
 * two concurrent turns updating a JSON aggregate would silently lose one of
 * the two counts, and an undercount is exactly the error that would retire a
 * skill people are using.
 *
 * Aggregation happens at read time, in the lifecycle pass, where there is one
 * reader and no race.
 *
 * A read is the honest unit here. It means the model decided this skill was
 * the right thing to load for a live request — which is a real signal, and
 * more than the catalogue had before. It is NOT evidence the skill produced a
 * better answer; nothing in the log can show that. Judging that is what the
 * review pass is for, and it is a judgment, labelled as one.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../util/atomic-write.ts";

export type UsageEvent = {
  skill: string;
  /** Session that read it. Chat identity, for "used in N different rooms". */
  session: string;
  /** Separate visibility for a fresh job without changing usage attribution. */
  freshRun?: string;
  at_ms: number;
  /**
   * Which text of the skill was read (`skillVersion`). Absent on reads
   * recorded before skills had versions.
   */
  v?: string;
};

export type UsageSummary = {
  reads: number;
  sessions: Set<string>;
  first_ms: number;
  last_ms: number;
};

function usageLogPath(dataDir: string): string {
  return join(dataDir, "state", "skill-usage.jsonl");
}

/**
 * Record one read. Deliberately swallows every error: a failed write to a
 * telemetry file must never take down the tool call that a person is waiting
 * on. The cost of a lost line is a slightly low count; the cost of a thrown
 * error here is a broken `read_skill`.
 */
export function recordSkillRead(dataDir: string, skill: string, session: string, v?: string): void {
  try {
    const p = usageLogPath(dataDir);
    mkdirSync(dirname(p), { recursive: true });
    const event: UsageEvent = {
      skill,
      session,
      freshRun: process.env.EDMUND_FRESH_RUN,
      at_ms: Date.now(),
      ...(v ? { v } : {}),
    };
    appendFileSync(p, `${JSON.stringify(event)}\n`);
  } catch {
    // Telemetry is never load-bearing.
  }
}

export function readUsageEvents(dataDir: string, sinceMs = 0): UsageEvent[] {
  const p = usageLogPath(dataDir);
  if (!existsSync(p)) return [];
  const out: UsageEvent[] = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as UsageEvent;
      if (typeof e.skill !== "string" || typeof e.at_ms !== "number") continue;
      if (e.at_ms < sinceMs) continue;
      // The whole line is kept, not a list of the fields known today:
      // `pruneUsage` writes the file back from what this returns, and a
      // field left out here is deleted from every line at the next prune.
      out.push({ ...e, skill: e.skill, session: e.session ?? "", at_ms: e.at_ms });
    } catch {
      // A torn line from a crashed append. Skip it, keep the rest.
    }
  }
  return out;
}

export function summarizeUsage(events: UsageEvent[]): Map<string, UsageSummary> {
  const out = new Map<string, UsageSummary>();
  for (const e of events) {
    const cur = out.get(e.skill);
    if (!cur) {
      out.set(e.skill, {
        reads: 1,
        sessions: new Set([e.session]),
        first_ms: e.at_ms,
        last_ms: e.at_ms,
      });
      continue;
    }
    cur.reads++;
    cur.sessions.add(e.session);
    cur.first_ms = Math.min(cur.first_ms, e.at_ms);
    cur.last_ms = Math.max(cur.last_ms, e.at_ms);
  }
  return out;
}

/**
 * Drop events older than `keepDays`, rewriting the file.
 *
 * Called from the lifecycle pass, which is the one place with a single
 * writer. Retention has to outlive the retirement window by a wide margin —
 * pruning an event that a "has this ever been used?" check still needs would
 * make the log itself the reason a skill gets retired.
 */
export function pruneUsage(dataDir: string, keepDays: number, now = Date.now()): number {
  const p = usageLogPath(dataDir);
  if (!existsSync(p)) return 0;
  const cutoff = now - keepDays * 86_400_000;
  const kept = readUsageEvents(dataDir, cutoff);
  atomicWriteFileSync(p, kept.map((e) => `${JSON.stringify(e)}\n`).join(""), {
    maxBytes: Number.POSITIVE_INFINITY,
  });
  return kept.length;
}

/**
 * How far back the usage log must be readable for a retirement decision to
 * be sound.
 *
 * This is the trap the whole pass turns on. If usage retention is shorter
 * than the grace period, a skill read once on day one looks unread on day
 * forty, and the pass retires the skills that are working. Retention is
 * therefore derived from the grace period rather than configured beside it —
 * two independent numbers that must satisfy an inequality is a bug waiting
 * for someone to tune one of them.
 */
export function usageRetentionDays(graceDays: number): number {
  return Math.max(90, graceDays * 3);
}

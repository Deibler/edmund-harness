import { open } from "node:fs/promises";
import { humanCount, humanMs, log, shortSession } from "../util/log.ts";
import type { CompactionEvent } from "./auto-compact.ts";
import { sessionFilePath } from "./session-compact.ts";

/**
 * What a compaction carried over word for word, measured from the transcript.
 *
 * The CLI began putting the user's earlier messages back after a compaction in
 * some version between 2.1.330 and 2.1.358, said so nowhere, and it cost up to
 * 47,400 tokens a time for a month before anybody added it up. The harness's
 * part of a turn is left out of that only by where it stands and how it is
 * marked (util/aside.ts), which is the CLI's rule and can change with any
 * update. So every compaction says what it kept, and says it as a warning when
 * any of the harness's own text is in it again.
 */

/** The summary row holds the kept messages and is within this much of the end. */
const TAIL_BYTES = 6_000_000;
/** The row is written just after the boundary the stream reports. */
const WRITTEN_WITHIN_MS = 3_000;

export type Kept = {
  messages: number;
  chars: number;
  /** Characters of kept messages with the harness's own mark in them. */
  ours: number;
};

/** What the last compaction in a transcript kept, or null when it shows none. */
export function whatWasKept(transcript: string): Kept | null {
  const at = transcript.lastIndexOf('"subtype":"compact_boundary"');
  if (at < 0) return null;
  for (const line of transcript.slice(at).split("\n")) {
    if (!line.includes('"isCompactSummary":true')) continue;
    try {
      const row = JSON.parse(line) as { earlierMessages?: { kind?: string; text?: string }[] };
      const kept: Kept = { messages: 0, chars: 0, ours: 0 };
      for (const each of row.earlierMessages ?? []) {
        const text = each.text ?? "";
        kept.chars += text.length;
        if (each.kind !== "user") continue;
        kept.messages++;
        if (text.includes("system-reminder")) kept.ours += text.length;
      }
      return kept;
    } catch {
      return null;
    }
  }
  return null;
}

async function tailOf(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await file.close();
  }
}

/** The one line a finished compaction leaves in the log, whoever started it. */
export async function logCompaction(
  sessionKey: string,
  c: CompactionEvent,
  /** The conversation's folder, which names the transcript's. */
  cwd: string | undefined,
  waitMs = WRITTEN_WITHIN_MS,
): Promise<void> {
  let kept: Kept | null = null;
  if (cwd && c.sessionId) {
    await Bun.sleep(waitMs);
    kept = await tailOf(sessionFilePath(cwd, c.sessionId))
      .then(whatWasKept)
      .catch(() => null);
  }
  const fields = {
    session: shortSession(sessionKey),
    by: c.trigger === "manual" ? "harness, between turns" : "cli, in the middle of a turn",
    before: c.preTokens !== undefined ? humanCount(c.preTokens) : undefined,
    took: c.durationMs !== undefined ? humanMs(c.durationMs) : undefined,
    ...(kept ? { kept_messages: kept.messages, kept_chars: humanCount(kept.chars) } : {}),
  };
  if (kept && kept.ours > 0)
    log.warn("compaction", "done, and kept text of the harness's own (util/aside.ts)", {
      ...fields,
      ours_chars: humanCount(kept.ours),
    });
  else log.info("compaction", "done", fields);
}

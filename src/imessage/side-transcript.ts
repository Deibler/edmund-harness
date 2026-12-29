import type { HistoryLine } from "./history.ts";

/**
 * The part of a conversation that did not go through Messages.
 *
 * What a person writes on the website is in the same conversation as their
 * texts and is not in chat.db. Every reader of a conversation is handed a
 * `ChatDb`, so the other half hangs from it (`ChatDb.side`) and is merged in
 * where the lines are read: a reader cannot be written that forgets it.
 */
export type SideTranscript = {
  /** The latest `limit` lines before a moment, oldest first. A task's lines are not among them. */
  before: (chatGuid: string, beforeMs: number, limit: number) => HistoryLine[];
  countBefore: (chatGuid: string, beforeMs: number) => number;
  /** A task's own lines before a moment; for a conversation, those of all its tasks. */
  inTasks: (sessionKey: string, beforeMs: number, limit: number) => HistoryLine[];
  /** Lines holding `needle` (all of them without one), newest first. */
  search: (
    chatGuids: readonly string[],
    filter: { needle?: string; sinceMs?: number; untilMs?: number; limit: number },
  ) => HistoryLine[];
  /** One message by its guid, with the files it carried. */
  find: (msgGuid: string) => { line: HistoryLine; files: string[] } | null;
};

/** Two runs of lines as one conversation: in time order, the latest `limit`. */
export function mergeLines(
  lines: HistoryLine[],
  side: HistoryLine[],
  limit: number,
): HistoryLine[] {
  if (side.length === 0) return lines;
  return [...lines, ...side].sort((a, b) => a.timestampMs - b.timestampMs).slice(-limit);
}

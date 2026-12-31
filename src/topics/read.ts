import type { ChatDb } from "../imessage/db.ts";
import { getMessagesBefore } from "../imessage/history.ts";
import type { HistoryLine } from "../imessage/types.ts";
import { findCalled, keyTerms, matchNamed } from "../util/name-match.ts";
import type { Topic } from "./types.ts";

/** Finding a topic by what someone calls it, and reading back what was said about it. */

const PER_SPAN = 200;

/** A word shorter than this is in too many sentences to mean one thing. */
const TELLING_CHARS = 4;

const everything = (t: Topic): string =>
  [t.title, t.summary, ...t.facts.map((f) => `${f.label} ${f.value}`)].join(" ");

/**
 * The topics a message may be about: one it names, or whose title has a word
 * in it that no other topic mentions. People say "the ferry", not "Ferry for
 * the cabin". Replayed on 2026-12-23 over a week of one conversation (157
 * messages, 28 topics): whole names alone found a topic that had come back 0
 * times; with the one word it was 18, and 12 of those were what the message
 * was about. So what is made of it has to say "may".
 */
export function topicsIn(topics: readonly Topic[], message: string): Topic[] {
  const said = new Set(keyTerms(message));
  const mentions = new Map<string, number>();
  for (const t of topics) {
    for (const term of new Set(keyTerms(everything(t)))) {
      mentions.set(term, (mentions.get(term) ?? 0) + 1);
    }
  }
  const named = new Set(matchNamed(topics, (t) => t.title, message));
  const telling = (term: string) =>
    term.length >= TELLING_CHARS && said.has(term) && mentions.get(term) === 1;
  return topics.filter((t) => named.has(t) || keyTerms(t.title).some(telling));
}

export const findTopics = (topics: readonly Topic[], called: string): Topic[] =>
  findCalled(topics, called, (t) => t.title, everything);

/** The messages of a topic's stretches, oldest first. */
export function topicMessages(chatDb: ChatDb, chatGuids: string[], topic: Topic): HistoryLine[] {
  const lines = new Map<string, HistoryLine>();
  for (const guid of chatGuids) {
    for (const [from, to] of topic.spans) {
      for (const l of getMessagesBefore(chatDb, guid, to + 1, PER_SPAN)) {
        if (l.timestampMs >= from && !l.isTapback) lines.set(l.msgGuid ?? `${l.rowId}`, l);
      }
    }
  }
  return [...lines.values()].sort((a, b) => a.timestampMs - b.timestampMs);
}

/**
 * Which parts of a reply that is still being written are safe to say.
 *
 * The final reply is only the text after the last tool call, so speech that
 * starts early can say something the final reply drops. A sentence is released
 * only once the model has kept writing past it, a sentence that announces work
 * ("let me check") is held much longer, and a tool call throws away whatever
 * has not been released. Control words stop the stream altogether.
 */

import {
  CONTROL_SENTINELS,
  looksLikeIntentionalSilence,
  markdownToPlaintext,
  sentinelAt,
} from "../../../src/channels/sanitize-outbound.ts";
import { speakable, takeSentences } from "../../../src/voice/text.ts";

/** Text that must follow a sentence before it is released. */
const HOLD_AHEAD_CHARS = 48;
/**
 * The first sentence waits for the reply to be finished, because its last line
 * may say to keep quiet. A keep-quiet reply is a few lines of explanation at
 * most, so past this much more text it is an answer and starts early.
 */
const HOLD_FIRST_CHARS = 400;
/** ...and for one that sounds like the lead-in to a tool call. */
const HOLD_ANNOUNCE_CHARS = 240;

const MARKER = /\[\s*SILENT\s*\]|<\/?(?:thinking|scratchpad|relevant_memories|final)\b/i;
/** While it is being written, the words anywhere stop the early speech. */
const CONTROL_WORD = new RegExp(`KEEP[_ ](?:QUIET|DRAFT)|${MARKER.source}`, "i");
/** A finished text is vetoed only by a line that says so, as everywhere else. */
const vetoed = (text: string) =>
  MARKER.test(text) || CONTROL_SENTINELS.some((word) => sentinelAt(text, word));
const TOOL_NAME = /mcp__|\b(?:speak_on_mirror|render_mirror_content|send_message|tool_use)\b/i;
const ANNOUNCEMENT =
  /^(?:(?:ok|okay|sure|alright|right|got it|great|absolutely|yes|yeah)[,.!]?\s+)*(?:let me|let's (?:see|check)|i['’]?ll (?:check|look|search|pull|grab|find|see|get|take|put)|i['’]?m (?:going to|checking|looking|searching|pulling)|checking|looking|searching|pulling|one (?:sec|second|moment)|just a (?:sec|second|moment)|hang on|hold on|give me)\b/i;

/** Reply text as it should be said: no markup, links or internal markers. */
export function spokenForm(text: string): string {
  const plain = markdownToPlaintext(speakable(text.replace(/\[\s*thread[^\]]*\]/gi, "")))
    .replace(/\bhttps?:\/\/\S+?(?=[.,;:!?)]*(?:\s|$))/gi, "")
    .replace(/\bwww\.\S+?(?=[.,;:!?)]*(?:\s|$))/gi, "")
    .replace(/\(\s*\)/g, "")
    .replace(/^\s*[-•*]\s+/gm, "")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(plain) || vetoed(plain)) return "";
  if (!TOOL_NAME.test(plain)) return plain;
  // Talk about the tools themselves is for the log, not the room.
  return sentencesOf(plain)
    .filter((sentence) => !TOOL_NAME.test(sentence))
    .join(" ");
}

const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function sentencesOf(text: string): string[] {
  const { sentences, rest } = takeSentences(text);
  return rest.trim() ? [...sentences, rest.trim()] : sentences;
}

export class ReplyStream {
  private buffer = "";
  private blocked = false;
  /** Letters and digits of everything released, in order. */
  private released = "";
  private readonly releasedSentences = new Set<string>();

  /**
   * `eager` says every finished sentence at once, and keeps what a tool call
   * would throw away: for a voice whose words are all meant to be heard.
   */
  constructor(
    private readonly holdFirst = HOLD_FIRST_CHARS,
    private readonly eager = false,
  ) {}

  /** Released sentences that were never said after all, newest last. */
  forget(unsaid: readonly string[]): void {
    for (const sentence of [...unsaid].reverse()) {
      const bare = letters(sentence);
      this.releasedSentences.delete(bare);
      if (this.released.endsWith(bare)) this.released = this.released.slice(0, -bare.length);
    }
  }

  /** Add model text; returns the sentences that may now be said. */
  push(delta: string): string[] {
    this.buffer += delta;
    if (this.blocked) return [];
    if (CONTROL_WORD.test(this.buffer)) {
      this.blocked = true;
      return [];
    }
    // Inside an unclosed code block nothing is speakable yet.
    if ((this.buffer.match(/```/g)?.length ?? 0) % 2 === 1) return [];
    const out: string[] = [];
    for (;;) {
      const sentence = takeSentences(this.buffer).sentences[0];
      if (!sentence) break;
      const end = this.buffer.indexOf(sentence) + sentence.length;
      const after = this.buffer.slice(end).trim();
      // "Sure." ahead of "Let me check" is part of the same lead-in.
      const leadIn = ANNOUNCEMENT.test(sentence) || ANNOUNCEMENT.test(after);
      const ahead = leadIn ? HOLD_ANNOUNCE_CHARS : HOLD_AHEAD_CHARS;
      const first = leadIn ? Math.max(ahead, this.holdFirst) : this.holdFirst;
      if (!this.eager && after.length < (this.released ? ahead : first)) break;
      if (!this.released && looksLikeIntentionalSilence(sentence)) {
        this.blocked = true;
        break;
      }
      this.buffer = this.buffer.slice(end);
      this.release(sentence, out);
    }
    return out;
  }

  /** The words written so far, finished or not: eager, before a tool runs. */
  flush(): string[] {
    const out: string[] = [];
    if (!this.blocked) this.release(this.buffer.trim(), out);
    this.buffer = "";
    return out;
  }

  private release(sentence: string, out: string[]): void {
    const spoken = spokenForm(sentence);
    if (!spoken) return;
    this.released += letters(spoken);
    this.releasedSentences.add(letters(spoken));
    out.push(spoken);
  }

  /** A tool call began: what was being written is not part of the final reply. */
  toolStarted(): void {
    this.buffer = "";
    this.blocked = false;
  }

  /** The model is writing text that has not been released yet. */
  writing(): boolean {
    return !this.blocked && /[\p{L}\p{N}]/u.test(this.buffer);
  }

  get spokeAnything(): boolean {
    return this.released.length > 0;
  }

  /** What is left to say of the final reply, never repeating what was released. */
  remainder(finalReply: string): string {
    const clean = spokenForm(finalReply);
    if (!this.released || !clean) return clean;
    let matched = 0;
    let index = 0;
    for (const char of clean) {
      if (matched === this.released.length) break;
      const bare = letters(char);
      if (bare && !this.released.startsWith(bare, matched)) break;
      matched += bare.length;
      index += char.length;
    }
    if (matched === this.released.length) {
      return clean.slice(index).replace(/^[^\p{L}\p{N}"'(]+/u, "");
    }
    // The reply was rewritten (words before a tool call, say): skip by sentence.
    return sentencesOf(clean)
      .filter((sentence) => !this.releasedSentences.has(letters(sentence)))
      .join(" ");
  }
}

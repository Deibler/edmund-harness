/**
 * Was something heard in the follow-up window meant for the mirror?
 *
 * No name is needed there, so this is the only check. Ignoring a real
 * follow-up is worse than answering an odd one: everything is taken unless it
 * is plainly noise, a scrap of a sentence, or talk between other people.
 */

import { conversationIntent } from "./utterance.ts";

const FILLERS = new Set([
  "um",
  "uh",
  "uhh",
  "umm",
  "hmm",
  "hm",
  "mm",
  "mhm",
  "ah",
  "er",
  "eh",
  "huh",
  "oh",
]);
/** Words that carry no request on their own. A short line of only these is a scrap. */
const SCRAPS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "but",
  "for",
  "i",
  "if",
  "in",
  "is",
  "like",
  "of",
  "on",
  "or",
  "so",
  "than",
  "that",
  "the",
  "then",
  "to",
  "was",
  "with",
  "you",
]);

const STORYTELLING =
  /^(?:(?:so|and|but|yeah|oh)[, ]+)*(?:anyway[, ]+)?(?:(?:he|she|they)(?:['’]s| is| was| were|['’]re) (?:like|all like)\b|(?:then )?(?:he|she|they|i) (?:said|goes|went like|told (?:him|her|them))\b)/i;

const ASKING_ABOUT_THEIRS =
  /^(?:(?:so|and|but|oh|hey)[, ]+)*(?:did|have|are|were) you\b.*\byour (?:mom|mum|dad|mother|father|sister|brother|parents|wife|husband|boss)\b/i;

export function followupVerdict(
  transcript: string,
  context: { askedQuestion: boolean; household: readonly string[] },
): "take" | "noise" | "fragment" | "someone_else" | "overheard" {
  const text = transcript.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, " ").trim();
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'’ ]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.every((word) => FILLERS.has(word))) return "noise";
  // What Whisper writes for a cough or a bump.
  if (words.length === 1 && words[0] === "you") return "noise";
  // Asked a question, almost anything is an answer to it.
  if (context.askedQuestion) return "take";
  if (words.length <= 3 && words.every((word) => SCRAPS.has(word) || FILLERS.has(word))) {
    return "fragment";
  }
  const addressed = /^([\p{L}'’-]+)\s*,/u.exec(text)?.[1]?.toLowerCase();
  if (addressed && context.household.some((name) => name.toLowerCase() === addressed)) {
    return "someone_else";
  }
  if (STORYTELLING.test(text)) return "overheard";
  // The mirror has no sister: this is one person asking another.
  if (ASKING_ABOUT_THEIRS.test(text)) return "someone_else";
  return "take";
}

/** A clause that only acknowledges, and so can sit beside a goodbye. */
const ACKNOWLEDGES =
  /^(?:(?:its|thats|im)?\s*(?:all )?(?:good|fine|great|cool|ok|okay|alright|all right|awesome|perfect|nice)|thanks|thank you|sounds good)$/;
const PARTING =
  /^(?:(?:ok|okay|alright)\s+)?(?:ill|i will)\s+(?:talk (?:to|with) you|talk|see you|catch you)\s*(?:later|soon|tomorrow|tonight|in the morning)?(?:\s+(?:edmund|bud|man|buddy))?$/;

/** "It's good. I'll talk to you later.": a goodbye said in more than one piece. */
export function isClosing(transcript: string): boolean {
  // A short answer can end in a separate farewell. A quoted word in
  // a request ("call it goodbye") is not a farewell.
  const last = transcript.trim().match(/^([^.!?]+)[.!]+\s*((?:good)?bye(?:[ -]bye)?)[.!]*$/i);
  if (
    last &&
    last[1]!.split(/\s+/).length <= 6 &&
    !/\d|\b(?:tell|say|call|called|name|named|set|text|send|repeat|write|play)\b/i.test(last[1]!)
  )
    return true;
  let parting = false;
  for (const raw of transcript.split(/[.!?,;]+/)) {
    // "7:30, thanks" is an answer: a number is never part of a goodbye.
    if (/\d/.test(raw)) return false;
    const clause = raw
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[^a-z\s]/g, " ")
      .trim();
    if (!clause) continue;
    if (PARTING.test(clause) || conversationIntent(clause) === "bye") parting = true;
    else if (!ACKNOWLEDGES.test(clause)) return false;
  }
  return parting;
}

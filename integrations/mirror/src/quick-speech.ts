/** Keep whole sentences within the spoken limit. Leave intent to the quick model. */
import { speakable } from "../../../src/voice/text.ts";

export const ANSWER_CHARS = 170;
export const STATUS_CHARS = 75;
export const COMMAND_CHARS = 30;
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

/** Never break a sentence on a word or decimal. A second sentence might hold
 * the answer. Keep it unless the complete result is already on the glass. */
export function shortAnswer(text: string, limit = ANSWER_CHARS, onGlass = false): string | null {
  const clean = speakable(text);
  const parts = Array.from(sentences.segment(clean), ({ segment }) => segment.trim()).filter(
    Boolean,
  );
  const first = parts[0];
  if (!first || first.length > limit) return null;
  if (parts.length === 1) return first;
  if (limit === ANSWER_CHARS) {
    if (parts.length === 2 && clean.length <= limit) return clean;
    if (!onGlass) return null;
    // A longer result is already on screen. Keep the opening if it carries the figures.
    const opening = parts.slice(0, 2).join(" ");
    const brief = opening.length <= limit ? opening : first;
    return supported(clean, brief) ? brief : null;
  }
  // Two short clauses fit in one breath without another model call.
  if (parts.length === 2 && first.endsWith(".") && parts[1]!.endsWith(".")) {
    const joined = `${first.slice(0, -1)} — ${parts[1]}`;
    if (joined.length <= limit) return joined;
  }
  return null;
}

/** A rewrite cannot silently change a time, quantity or reading. */
export function supported(line: string, source: string): boolean {
  const numbers = (text: string) => text.match(/\d+(?:[.:]\d+)*/g) ?? [];
  const originals = new Set(numbers(source));
  return numbers(line).every((n) => originals.has(n));
}

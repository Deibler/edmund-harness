/**
 * What the harness adds to a turn, marked as its own.
 *
 * A turn holds two kinds of text: what somebody said, and what the harness put
 * beside it (notes, recall, a job's instructions, a finished result). To
 * Claude Code both arrive as the user's message, and after a compaction it puts
 * the user's earlier messages back word for word. Over 20 conversations 7.5% of
 * what it put back was anybody's words; the rest was ours, 13,600 to 47,400
 * tokens each time (2026-12-29, CLI 2.1.358).
 *
 * It leaves out what stands inside `<system-reminder>`, its own mark for
 * context that nobody typed. So the harness's part of a turn goes in an aside,
 * and the header (who, when) and the person's words stay outside.
 *
 * Only at the start or the end of a turn, any number of them. One in the
 * middle is kept whole, with its tag made inert (measured: a header, an aside
 * and then the words was the first layout tried, and it saved nothing).
 *
 * Never send an aside alone. A message that arrives mid-turn and holds nothing
 * else is passed on with the system's authority instead of the conversation's,
 * and a finished result can quote a stranger's page. A line that says what the
 * aside is goes first, outside it (`labelled`).
 */

const OPEN = "<system-reminder>";
const CLOSE = "</system-reminder>";
const TAG = /<(\/?)\s*system-reminder\b[^>]*>/gi;
const ASIDE = /<system-reminder>\n?([\s\S]*?)\n?<\/system-reminder>/g;

/** Text with any such tag in it made inert: quoted text must not open or close one. */
export function withoutReminderTags(text: string): string {
  return text.replace(TAG, (_, slash) => `(${slash}system-reminder)`);
}

/** The harness's own part of a turn. Empty parts are left out; nothing in, nothing out. */
export function aside(...parts: (string | null | undefined)[]): string {
  const text = parts.filter((p) => p?.trim()).join("\n\n---\n\n");
  return text ? `${OPEN}\n${withoutReminderTags(text)}\n${CLOSE}` : "";
}

/** An aside under the line that says what it is. */
export function labelled(label: string, ...parts: (string | null | undefined)[]): string {
  return [label, aside(...parts)].filter(Boolean).join("\n\n");
}

/** The turn without the marks, for a model whose CLI gives them no meaning and for reading back. */
export function asideShown(turn: string): string {
  return turn.replace(ASIDE, "$1");
}

/**
 * What a compaction keeps of a turn, by the CLI's own rule: the asides it
 * starts and ends with are left out, and one in the middle is not.
 */
export function outsideAsides(turn: string): string {
  const one = "<system-reminder>(?:(?!</system-reminder>)[\\s\\S])*</system-reminder>";
  return turn
    .replace(new RegExp(`^(?:\\s*${one})+`), "")
    .replace(new RegExp(`(?:${one}\\s*)+$`), "")
    .trim();
}

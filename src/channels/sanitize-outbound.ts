/**
 * Strip internal scaffolding from Claude's final reply before it hits iMessage.
 * Normally `claude -p` stream-json gives clean text, but the model occasionally
 * emits thinking blocks, role markers, or memory annotations — especially when
 * it misinterprets system-prompt instructions.
 */
const STRIP_TAGS = [
  /<thinking>[\s\S]*?<\/thinking>/gi,
  /<scratchpad>[\s\S]*?<\/scratchpad>/gi,
  /<relevant_memories>[\s\S]*?<\/relevant_memories>/gi,
  /<final>|<\/final>/gi,
];

const ROLE_LINE = /^(system|assistant|user)\s*:\s*/gim;

/**
 * Every control word the harness asks the model to emit. None is ever meant
 * for a person: KEEP_QUIET vetoes a reply, KEEP_DRAFT keeps a coalesced draft.
 * A bare `KEEP_DRAFT` reached a person on 2026-10-21 because only KEEP_QUIET
 * was handled here. A word added to a prompt goes in this list, and the test
 * runs over the list, so a new one is covered the day it is added.
 */
export const CONTROL_SENTINELS = ["KEEP_QUIET", "KEEP_DRAFT"] as const;
export type ControlSentinel = (typeof CONTROL_SENTINELS)[number];

/** A line that is a control word, as the model writes them: in backticks or
 *  not, "KEEP DRAFT" with a space, and with or without a short trailing note
 *  ("KEEP_DRAFT - the new message is unrelated"). */
const sentinelPattern = (words: readonly string[]) =>
  new RegExp(
    `^\\s*\`?(?:${words.map((w) => w.replace("_", "[_ ]")).join("|")})\`?(?:\\s*$|\\s*[-—:.!,(].{0,120}$)`,
    "i",
  );
const sentinelLine = (word: string) => sentinelPattern([word]);

/**
 * True when `word` is the whole reply or its first or last non-blank line:
 * the model's statement of intent for the turn, with or without a line of
 * narration beside it.
 */
export function sentinelAt(text: string, word: ControlSentinel): boolean {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) return false;
  const re = sentinelLine(word);
  return re.test(first) || re.test(last);
}
const INTERNAL_SEP = /^###\+#.*$/gm;

/**
 * The model asks for a reply to be threaded under the message it answers by
 * starting it with this. A turn that has such a message reads it first
 * (channels/turn.ts). A scheduled, recovery or proactive turn has none, and
 * the word used to reach the person: it is taken off here, where every text
 * passes.
 */
export const THREAD_MARKER = /^\s*\[(?:thread(?:ed)?|reply)\]\s*/i;

export function sanitizeOutbound(raw: string): string {
  const text = raw.replace(THREAD_MARKER, "");
  // KEEP_QUIET is the model's explicit veto sentinel. The persona promises
  // it works in EVERY venue (see persona/VENUE_DM.md, VENUE_GROUP.md) — reply
  // with `KEEP_QUIET`, alone or as the first or last line, and the harness
  // drops the output silently. It's
  // checked here, before any other processing, so the veto is honored on every
  // path that goes through deliverReply (channels turn, recovery, cron fire,
  // the send_message tool) — not just the proactive fire path that had its own
  // inline check. Without this, a veto on a normal inbound turn shipped the
  // literal string "KEEP_QUIET" to the chat.
  if (isKeepQuiet(text)) return "";
  // Every control word as the first or last line, in backticks or with a note
  // beside it. Outside a coalesce pass (which handles it before delivery)
  // KEEP_DRAFT means the same as KEEP_QUIET: nothing new to send.
  if (CONTROL_SENTINELS.some((word) => sentinelAt(text, word))) return "";
  let out = text;
  for (const re of STRIP_TAGS) out = out.replace(re, "");
  out = out.replace(ROLE_LINE, "");
  out = out.replace(INTERNAL_SEP, "");
  out = stripAITypography(out);
  // Collapse runs of blank lines.
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  if (looksLikeIntentionalSilence(out)) return "";
  return out;
}

const KEEP_QUIET_LINE = /^\s*KEEP_QUIET\s*$/i;

/**
 * The `KEEP_QUIET` veto as the model actually emits it.
 *
 * The persona asks for exactly the sentinel and nothing else, and for a long
 * time only that exact shape was honored. In practice the model sometimes puts
 * a line of narration beside it ("Already answered in the thread, leaving it
 * there." then the sentinel, or the sentinel first and a note to itself after),
 * and the exact match let narration and sentinel ship together as one bubble
 * (2026-09-19). The sentinel states the model's intent for the whole turn, so
 * it vetoes when it is the whole reply or its first or last non-blank line;
 * whatever stood beside it is dropped and returned as `narration` so the
 * delivery path can count the leak it prevented. A sentinel inside a sentence,
 * or on a line in the middle of a reply, is not a veto: a real message that
 * explains the mechanism must never be eaten.
 */
export function keepQuietVeto(text: string): { vetoed: boolean; narration: string } {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) return { vetoed: false, narration: "" };
  if (!KEEP_QUIET_LINE.test(first) && !KEEP_QUIET_LINE.test(last)) {
    return { vetoed: false, narration: "" };
  }
  const narration = lines
    .filter((line) => !KEEP_QUIET_LINE.test(line))
    .join("\n")
    .trim();
  return { vetoed: true, narration };
}

/** True when the reply carries the `KEEP_QUIET` veto (see `keepQuietVeto`). */
export function isKeepQuiet(text: string): boolean {
  return keepQuietVeto(text).vetoed;
}

/**
 * The model sometimes responds to a "no-op" wake-up (a poke firing after the
 * work already finished, a duplicate cron, etc.) by producing a short reply
 * that *describes* its intent to stay silent — "Silent, nothing owed",
 * "(no response needed)", "Staying quiet on this one." Whatever the
 * reasoning, the harness will dutifully send that text to the user, who
 * sees a string of bot-shaped meta-replies stack up in the thread (the
 * exact failure mode that prompted this filter).
 *
 * Real silence is an EMPTY assistant message — the runner already treats an
 * empty reply as a tool-only turn and skips delivery. This filter is the
 * backstop: if the whole reply is short and reads as a silence-intent
 * statement rather than a real message, drop it.
 *
 * Bias is toward false negatives: only catch patterns that wouldn't appear
 * inside a real reply. We require both a short total length (<140 chars)
 * AND the silence marker to be the leading content, so a normal sentence
 * that happens to mention "no response needed" mid-text won't be eaten.
 */
export function looksLikeIntentionalSilence(text: string): boolean {
  const stripped = text.replace(/^[\s.,!?()[\]"'*_-]+/, "").toLowerCase();
  if (stripped.length === 0) return true;
  if (text.length > 140) return false;

  // Patterns the model has actually emitted in production thread leaks.
  // Add new ones here as they show up — keep them anchored to the start so
  // they only match silence-statements, not in-line phrasing.
  //
  // Defensive backstop. The persona now tells the model to always reply
  // when invoked (the harness has already decided invocation = response),
  // so these phrases shouldn't appear in normal output. But model drift
  // happens, and the failure mode — bot-narrating-itself shipped to a
  // group thread — is one of the worst AI tells. Keep dropping them.
  const SILENCE_OPENERS = [
    /^silent\b/,
    /^silence\b/,
    /^no (response|reply|action) needed/,
    /^no (response|reply)\b/,
    /^nothing (to add|owed|needed)/,
    /^already (handled|delivered|sent), no/,
    /^lurking\b/,
    /^standing down\b/,
    /^staying (out|quiet)\b/,
    /^not addressed to me\b/,
    /^group chat,? not addressed/,
  ];
  return SILENCE_OPENERS.some((re) => re.test(stripped));
}

/**
 * Replace typography patterns that flag a reply as AI-written and hurt
 * iMessage-bubble readability. The persona already bans these, but the
 * backstop runs on every outbound so drift from a single turn doesn't
 * leak into the user's thread.
 *
 * - Em-dash (—, U+2014): convert to " - " surrounded by one space on each
 *   side if it was being used as a pause. Strip the surrounding whitespace
 *   afterward to avoid double-spaces.
 * - En-dash (–, U+2013) inside words stays (used in ranges like "9–5"), but
 *   as a prose pause becomes " - ".
 * - Smart quotes (“ ” ‘ ’) → ASCII.
 * - Horizontal ellipsis (…) → "..." (three ASCII dots).
 * - Non-breaking space (U+00A0) → regular space.
 */
export function stripAITypography(text: string): string {
  return text
    .replace(/\s*—\s*/g, ", ")
    .replace(/(\s)–(\s)/g, "$1-$2")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\u2026/g, "...")
    .replace(/\u00A0/g, " ")
    .replace(/ {2,}/g, " ");
}

/**
 * iMessage doesn't render Markdown. Convert the common formatting to
 * plaintext so replies don't show `**bold**` literally.
 */
export function markdownToPlaintext(text: string): string {
  let out = text;
  // Preserve fenced code blocks verbatim.
  const fences: string[] = [];
  out = out.replace(/```[\s\S]*?```/g, (m) => {
    fences.push(m);
    return `\u0000FENCE${fences.length - 1}\u0000`;
  });
  // Headers: "## foo" → "foo"
  out = out.replace(/^#{1,6}\s+/gm, "");
  // Bold/italic/strike — strip markers, keep text.
  out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
  out = out.replace(/__([^_]+)__/g, "$1");
  out = out.replace(/~~([^~]+)~~/g, "$1");
  // Inline code → keep content without backticks.
  out = out.replace(/`([^`\n]+)`/g, "$1");
  // Links: [text](url) → "text (url)"
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
  // iMessage is plaintext — decode any HTML entities that slipped in (the model
  // sometimes emits "&gt;30" when writing about inequalities/comparisons; nothing
  // downstream un-escapes them, so recipients saw the literal entity). Decode the
  // common ones so they render as real characters. "&amp;" is decoded LAST so a
  // literal "&amp;gt;" (meaning the text "&gt;") doesn't get over-decoded to ">".
  out = out
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
  // List bullets: "- " stays (readable in iMessage).
  // Restore fences.
  out = out.replace(/\u0000FENCE(\d+)\u0000/g, (_, i) => fences[Number.parseInt(i, 10)] ?? "");
  return out;
}

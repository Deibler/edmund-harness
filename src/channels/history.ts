import type { WakeThread } from "../cron/wake-thread.ts";
import { formatHistoryLines, formatParticipantList } from "../imessage/history-format.ts";
import { type HistoryLine, getMessagesBefore, getRecentMessages } from "../imessage/history.ts";
import { getGroupParticipants } from "../imessage/participants.ts";
import { recentReactionsToMe } from "../imessage/reactions.ts";
import { lookupReplyContext } from "../imessage/reply-lookup.ts";
import { findTopicShifts, pickActiveSegment, segmentByGaps } from "../imessage/segment.ts";
import type { InboundMessage, ReplyContext } from "../imessage/types.ts";
import { copyAttachments } from "../persona/copy-received.ts";
import {
  chatIdFromKey,
  isGroupSession,
  isMirrorSession,
  isRetiredSession,
  isSmsSession,
  taskOf,
} from "../sessions/key.ts";
import type { SessionKey } from "../sessions/key.ts";
import { chatGuidsForSession } from "../sessions/session-scope.ts";
import { isWebInbound } from "../webchat/session.ts";
import type { Deps } from "./deps.ts";

/**
 * Bundle of derived envelope fields: speaker-tagged history lines, a one-line
 * scope summary, a coarse invocation classification (groups only), and an
 * optional catch-up nudge when the model is far behind in a busy thread.
 */
export type HistoryBundle = {
  /** Pre-formatted, speaker-tagged history lines for the envelope. */
  lines: string[];
  /** One-line scope summary (e.g. "12 msgs over 18m, active thread. You
   *  last replied 6m ago."). Undefined when history is empty. */
  scope: string | undefined;
  /** Invocation classification — only set for groups. */
  invocation: "direct" | "mid_thread" | "passing_reference" | "cold" | undefined;
  /** When set, an attention-grabbing nudge for the envelope: too many
   *  messages have piled up since the model last spoke, recommend
   *  calling `catch_me_up`. */
  catchUpNudge: string | undefined;
  /** The oldest message these lines show: for a group, the active thread's
   *  start, or its first kept line when the thread was trimmed; for a DM
   *  cold start, the first history line. Auto-recall excludes from here
   *  rather than its fixed window: a group turn shows
   *  only the active thread, so chatter from earlier the same day was in
   *  neither the history nor recall (30% of group turns missed messages in
   *  that gap, 2026-10-23). */
  shownSinceMs?: number;
};

/**
 * The chat.db ROWID history runs up to (exclusive). A chat.db message bounds
 * history at itself. A call utterance has no row (its id is negative, see
 * sessions/call-binding.ts), so its history runs up to the latest message; bounding at
 * the negative id would return nothing and present the call as a first meeting.
 */
export function historyBefore(msg: Pick<InboundMessage, "rowId">): number {
  return msg.rowId > 0 ? msg.rowId : Number.MAX_SAFE_INTEGER;
}

/**
 * Resolve threaded replies: if the inbound message has `replyToGuid`, fetch
 * the parent text/sender/attachments and copy any attachments into the sandbox
 * so the model can Read them just like current-batch attachments.
 */
export function buildReplyContext(
  batch: InboundMessage[],
  sandboxPath: string,
  deps: Deps,
): Map<string, { context: ReplyContext; senderLabel: string; attachmentPaths: string[] }> {
  const out = new Map<
    string,
    { context: ReplyContext; senderLabel: string; attachmentPaths: string[] }
  >();
  const { chatDb, contacts } = deps;
  for (const m of batch) {
    if (!m.replyToGuid) continue;
    if (out.has(m.replyToGuid)) continue;
    const parent = lookupReplyContext(chatDb, m.replyToGuid, m.chatGuid);
    if (!parent) continue;
    const senderLabel = parent.fromMe
      ? "You"
      : (contacts.label(parent.fromHandle) ?? parent.fromHandle ?? "?");
    const copied = copyAttachments(sandboxPath, parent.attachments, new Date(parent.timestampMs));
    const attachmentPaths = parent.attachments.map((src) => copied.get(src) ?? src);
    out.set(m.replyToGuid, { context: parent, senderLabel, attachmentPaths });
  }
  return out;
}

/**
 * Assemble the group-aware history view.
 *
 * Strategy:
 *
 *   1. Pull a generous candidate window (config.history_candidate_window,
 *      default 80) ending just before the inbound batch.
 *   2. Split into segments at silences ≥ thread_break_minutes (default 30
 *      min). The latest segment is the "active thread" — everything else
 *      is prior conversation that's not relevant to the current turn.
 *   3. Trim the active segment to `history_max_per_segment` (default 30).
 *      If trimmed, prefix the rendered output with a one-liner the model
 *      can read so it knows earlier messages exist (and can fetch them
 *      with `get_thread_context`).
 *   4. Find internal topic-shift gaps (≥ topic_shift_minutes, default 5
 *      min) and inject `--- Xm gap ---` markers in the rendered lines.
 *   5. Compute the scope descriptor from elapsed time + segment shape +
 *      whether the model has spoken in this thread already.
 *   6. Classify the invocation (direct / mid_thread / passing_reference
 *      / cold) — descriptive only, never used as a gating decision.
 *
 * DMs keep the old behavior: nothing on warm turns, full history on cold
 * starts. DMs are dyadic — speaker attribution and topic segmentation
 * don't earn their keep there.
 */
export function buildHistoryBundle(
  first: InboundMessage,
  inboundBatch: InboundMessage[],
  coldStart: boolean,
  isGroup: boolean,
  lastOutboundMs: number,
  deps: Deps,
  sessionKey: SessionKey,
): HistoryBundle {
  const { config, chatDb, contacts } = deps;
  if (config.behavior.history_messages === 0) {
    return { lines: [], scope: undefined, invocation: undefined, catchUpNudge: undefined };
  }

  // SMS sessions: chat.db has never heard of a Twilio conversation, so the
  // transcript lives in SmsStore and arrives through the deps.sms closure.
  // Without this branch the queries below would "succeed" with zero rows and
  // every SMS turn would present as a first meeting — the structural zero
  // that looks exactly like a quiet thread.
  if (isSmsSession(sessionKey)) {
    if (!deps.sms) {
      return { lines: [], scope: undefined, invocation: undefined, catchUpNudge: undefined };
    }
    const conversation = chatIdFromKey(sessionKey);
    // Strictly before the batch, as `historyBefore` bounds chat.db. The
    // webhook records a message before enqueueing it, stamped with the
    // inbound's own timestamp, so without this bound the transcript showed
    // the very text the body was about to show.
    const beforeBatch = (l: HistoryLine) => l.timestampMs < first.timestampMs;
    if (!isGroup) {
      // Same cold-start economics as the chat.db DM path: warm turns carry
      // no history block (the model has the running conversation), cold
      // starts get the recent transcript so nobody is re-introduced.
      const full = config.behavior.history_always || coldStart;
      if (!full) {
        return { lines: [], scope: undefined, invocation: undefined, catchUpNudge: undefined };
      }
      const lines = deps.sms
        .history(conversation, config.behavior.history_messages)
        .filter(beforeBatch);
      return {
        lines: formatHistoryLines(lines, contacts),
        scope: undefined,
        invocation: undefined,
        catchUpNudge: undefined,
        shownSinceMs: lines[0]?.timestampMs,
      };
    }
    // A group text gets the same active-thread view as an iMessage group.
    // It used to get the last `history_messages` lines on EVERY turn, warm
    // or cold: two months of one group on a "Good to know Edmund", eight
    // weeks of its own "Anytime, <name>. If you only catch one…" replies
    // in view, and a reply that was the ninth copy of that pattern
    // (measured 2026-11-03: ~3k history tokens per SMS group turn against
    // ~400 for an iMessage group).
    const candidates = deps.sms
      .history(conversation, config.behavior.history_candidate_window)
      .filter(beforeBatch);
    return groupHistoryBundle(candidates, {
      inboundBatch,
      inboundMs: first.timestampMs,
      lastOutboundMs,
      config,
      contacts,
      // Recall indexes chat.db only, so for a Twilio conversation nothing
      // outside the shown thread is reachable unless the model reads back.
      // A fresh session is the one turn that has none of it in context.
      pointToEarlier: coldStart,
    });
  }

  // ---- DM path (unchanged behavior) ----
  if (!isGroup) {
    const full = config.behavior.history_always || coldStart;
    if (!full) {
      return { lines: [], scope: undefined, invocation: undefined, catchUpNudge: undefined };
    }
    if (taskOf(sessionKey) !== null) {
      const lines = taskOpening(sessionKey, first, config.behavior.history_messages, deps);
      return { lines, scope: undefined, invocation: undefined, catchUpNudge: undefined };
    }
    // A website message is in the transcript under its own time, with no row
    // to stop before: bounding by time keeps the batch out of its own history.
    const lines = isWebInbound(first)
      ? getMessagesBefore(
          chatDb,
          first.chatGuid,
          first.timestampMs,
          config.behavior.history_messages,
        )
      : getRecentMessages(
          chatDb,
          first.chatGuid,
          historyBefore(first),
          config.behavior.history_messages,
        );
    return {
      lines: formatHistoryLines(lines, contacts),
      scope: undefined,
      invocation: undefined,
      catchUpNudge: undefined,
      // A cold start shows these lines, so recall starts where they do.
      shownSinceMs: lines[0]?.timestampMs,
    };
  }

  // ---- Group path: segment + classify ----
  const candidates = getRecentMessages(
    chatDb,
    first.chatGuid,
    historyBefore(first),
    config.behavior.history_candidate_window,
  );
  return groupHistoryBundle(candidates, {
    inboundBatch,
    inboundMs: first.timestampMs,
    lastOutboundMs,
    config,
    contacts,
    pointToEarlier: false,
  });
}

/** Lines of the conversation a task opens with. */
const BESIDE_A_TASK = 12;

/**
 * What a task on the website (`webchat/tasks.ts`) starts from: what was said
 * in it, and the end of the conversation it was opened beside, since people
 * open one to go on with something they were just talking about.
 */
function taskOpening(
  sessionKey: SessionKey,
  first: InboundMessage,
  limit: number,
  { chatDb, contacts }: Pick<Deps, "chatDb" | "contacts">,
): string[] {
  const at = first.timestampMs;
  const beside = getMessagesBefore(chatDb, first.chatGuid, at, BESIDE_A_TASK);
  const own = chatDb.side?.inTasks(sessionKey, at, limit) ?? [];
  const part = (name: string, lines: HistoryLine[]) =>
    lines.length > 0 ? [`  (${name})`, ...formatHistoryLines(lines, contacts)] : [];
  return [
    ...part("your conversation with them lately, beside this task", beside),
    ...part("said in this task so far", own),
  ];
}

/**
 * The group view over candidate lines, whichever store they came from:
 * active-thread selection, the per-thread cap, topic-shift markers, the
 * scope line, the invocation class and the catch-up nudge. chat.db groups
 * and Twilio group texts both come through here, so the two cannot drift
 * into showing a group different amounts of its own past.
 */
function groupHistoryBundle(
  candidates: HistoryLine[],
  args: {
    inboundBatch: InboundMessage[];
    inboundMs: number;
    lastOutboundMs: number;
    config: Deps["config"];
    contacts: Deps["contacts"];
    /** Say so when earlier threads exist but aren't shown (no recall reaches them). */
    pointToEarlier: boolean;
  },
): HistoryBundle {
  const { inboundBatch, inboundMs, lastOutboundMs, config, contacts } = args;
  if (candidates.length === 0) {
    return {
      lines: [],
      scope: "no prior messages in this chat",
      invocation: "cold",
      catchUpNudge: undefined,
    };
  }

  const breakMs = config.behavior.thread_break_minutes * 60_000;
  const minorBreakMs = config.behavior.topic_shift_minutes * 60_000;
  const segments = segmentByGaps(candidates, breakMs);
  const active = pickActiveSegment(segments, inboundMs);
  if (!active) {
    return {
      lines: [],
      scope: "no prior messages in this chat",
      invocation: "cold",
      catchUpNudge: undefined,
    };
  }

  const gapToInbound = inboundMs - active.endMs;
  const isolatedFromActive = gapToInbound >= breakMs;

  const cap = config.behavior.history_max_per_segment;
  const fullCount = active.lines.length;
  const omitted = Math.max(0, fullCount - cap);
  const trimmed = omitted > 0 ? active.lines.slice(-cap) : active.lines;

  const shifts = findTopicShifts({ ...active, lines: trimmed }, minorBreakMs);

  const renderedLines = formatHistoryLines(trimmed, contacts, shifts);
  if (omitted > 0) {
    renderedLines.unshift(
      `  (${omitted} earlier message${omitted === 1 ? "" : "s"} in this thread omitted — call get_thread_context to fetch them)`,
    );
  }
  if (args.pointToEarlier && candidates[0]!.timestampMs < active.startMs) {
    renderedLines.unshift(
      "  (Earlier conversations in this chat, from before this thread, are not shown and recall does not reach them — call get_thread_context if you need what was said before)",
    );
  }

  // Read from the segment itself. lastOutboundMs is stamped when the send
  // returns, after chat.db has dated the message, so when Edmund's reply
  // closed the segment the window test said he had never spoken: "You
  // haven't replied in this thread yet" sat right above his own reply in 39%
  // of group turns.
  const lastMine = active.lines.filter((l) => l.fromMe && !l.isTapback).pop();
  const botSpokeInActive = lastMine !== undefined;

  const invocation = classifyInvocation({
    inboundBatch,
    isolatedFromActive,
    activeMs: active.endMs - active.startMs,
    activeCount: fullCount,
    distinctSpeakers: countDistinctSpeakers(active.lines),
    botSpokeInActive,
    identityNames: config.identity.names,
  });

  const scope = describeScope({
    activeCount: fullCount,
    activeSpanMs: active.endMs - active.startMs,
    omitted,
    isolatedFromActive,
    gapToInbound,
    botSpokeInActive,
    msSinceBotSpoke: lastMine ? Date.now() - lastMine.timestampMs : null,
    distinctSpeakers: countDistinctSpeakers(active.lines),
    shifts: shifts.length,
  });

  const threshold = config.behavior.auto_catchup_threshold;
  const sinceLastSpoke =
    lastOutboundMs > 0 ? candidates.filter((l) => l.timestampMs > lastOutboundMs).length : 0;
  const catchUpNudge =
    threshold > 0 && sinceLastSpoke >= threshold
      ? buildCatchUpNudge(sinceLastSpoke, Date.now() - lastOutboundMs)
      : undefined;

  return {
    lines: renderedLines,
    scope,
    invocation,
    catchUpNudge,
    // Lines trimmed off the front stay findable by recall.
    shownSinceMs: trimmed[0]?.timestampMs ?? active.startMs,
  };
}

/**
 * The recent thread for a turn no message started: a scheduled event or a
 * proactive fire. Those turns resume the session's model conversation when
 * there is one. When there is none (first contact, a cleared or re-anchored
 * session, a provider switch) the model woke knowing only the event text: a
 * reminder landing in a live conversation it could not see, or a proactive
 * fire whose own rubric asks whether the person just wrote, with no way to
 * tell. This is the window an inbound cold start carries, read the same way:
 * SMS from its own store, orchestrator visibility applied, nothing for the
 * mirror sessions, which have no chat.
 */
export function recentThreadLines(
  sessionKey: SessionKey,
  chatGuid: string,
  deps: ThreadDeps,
  sinceMs = 0,
): string[] {
  return recentThreadWindow(sessionKey, chatGuid, deps, { sinceMs }).formatted;
}

/**
 * How much added context Claude Code keeps from one hook, in characters.
 * Read from the CLI's own handling (2.1.332) and from 42 runs of the
 * post-compaction hook in the transcripts kept on 2026-11-25: every one of
 * the 17 that was longer came back cut at exactly this length, and none of
 * the 25 that was shorter was touched.
 *
 * Over it the CLI saves the text to a file and puts a short preview in its
 * place; when it cannot write the file, which is always the case here (see
 * CLAUDE.md, "The CLI will not write through a linked session folder"), it
 * cuts the text at the limit. Either way the end is what goes, and a thread
 * listed oldest first ends with its newest messages. So nothing a hook adds
 * may be longer than this, and what has to give is the old end.
 */
export const HOOK_CONTEXT_LIMIT_CHARS = 10_000;

/** What the post-compaction hook says before the thread. */
const POST_COMPACT_PREAMBLE =
  "The conversation was just compacted, and the summary above paraphrases it. These are the " +
  "latest messages in this chat exactly as they were sent, oldest first. Where the summary " +
  "and these disagree, these are right: quote and act from these.";

/** How much of the thread the post-compaction hook re-injects: what the hook
 *  limit leaves after the preamble, about 2.4k tokens. It was 12,000 until
 *  2026-11-25, which the limit turned into "the newest 2,000 characters are
 *  missing" on 17 of 42 compactions. The window keeps the newest lines that
 *  fit. Recall reads the same budget to know where that window began. */
export const POST_COMPACT_THREAD_CHARS =
  HOOK_CONTEXT_LIMIT_CHARS - POST_COMPACT_PREAMBLE.length - 1;

/**
 * The text the hook adds after a compaction, or "" when there is no thread.
 * Never longer than the CLI keeps: lines within the budget fit as they are,
 * and a single message longer than the whole allowance is cut at its end
 * with a note saying so, because an unmarked cut reads as the whole message.
 */
export function postCompactContext(lines: string[]): string {
  if (lines.length === 0) return "";
  let kept = lines;
  const render = () => [POST_COMPACT_PREAMBLE, ...kept].join("\n");
  while (kept.length > 1 && render().length > HOOK_CONTEXT_LIMIT_CHARS) kept = kept.slice(1);
  const text = render();
  if (text.length <= HOOK_CONTEXT_LIMIT_CHARS) return text;
  const note = " [cut here: this message is longer than fits; get_message has all of it]";
  return text.slice(0, HOOK_CONTEXT_LIMIT_CHARS - note.length) + note;
}

/** What reading a session's recent thread needs. */
export type ThreadDeps = Pick<Deps, "config" | "chatDb" | "contacts" | "sms">;

/**
 * The latest `[behavior] history_messages` of a session's thread, oldest
 * first, as raw lines and as the envelope renders them. `beforeMs` reads the
 * thread as it stood at that moment; `budgetChars` drops the oldest lines
 * until the rendered text fits. The post-compaction hook re-injects exactly
 * this window, and recall excludes it as already in sight, so both read it
 * from here and cannot disagree about where it starts.
 */
export function recentThreadWindow(
  sessionKey: SessionKey,
  chatGuid: string,
  deps: ThreadDeps,
  opts: { sinceMs?: number; beforeMs?: number; budgetChars?: number } = {},
): { lines: HistoryLine[]; formatted: string[] } {
  const { config, chatDb, contacts } = deps;
  const sinceMs = opts.sinceMs ?? 0;
  const beforeMs = opts.beforeMs ?? Number.POSITIVE_INFINITY;
  const limit = config.behavior.history_messages;
  const empty = { lines: [], formatted: [] };
  if (limit <= 0 || isMirrorSession(sessionKey) || isRetiredSession(sessionKey)) return empty;
  let lines: HistoryLine[];
  if (isSmsSession(sessionKey)) {
    if (!deps.sms) return empty;
    lines = deps.sms
      .history(chatIdFromKey(sessionKey), limit)
      .filter((l) => l.timestampMs > sinceMs && l.timestampMs < beforeMs);
  } else {
    const before = Number.isFinite(beforeMs) ? beforeMs : Number.MAX_SAFE_INTEGER;
    const said =
      taskOf(sessionKey) === null
        ? getMessagesBefore(chatDb, chatGuid, before, limit)
        : (chatDb.side?.inTasks(sessionKey, before, limit) ?? []);
    lines = said.filter((l) => l.timestampMs > sinceMs);
  }
  let formatted = formatHistoryLines(lines, contacts);
  if (opts.budgetChars !== undefined) {
    let total = formatted.reduce((n, f) => n + f.length + 1, 0);
    let drop = 0;
    while (drop < formatted.length - 1 && total > opts.budgetChars) {
      total -= formatted[drop]!.length + 1;
      drop++;
    }
    lines = lines.slice(drop);
    formatted = formatted.slice(drop);
  }
  return { lines, formatted };
}

/**
 * Who is in a group session, as the `Participants:` labels the envelope
 * shows. Empty for a DM or when [behavior].participant_roster is off. An SMS
 * roster comes from the SMS store, because chat.db has no row for a Twilio
 * conversation. Inbound turns and wake-ups both read it here, so the two
 * cannot disagree about who is in the room.
 */
export function groupRoster(
  sessionKey: SessionKey,
  chatGuid: string,
  deps: Pick<Deps, "config" | "chatDb" | "contacts" | "sms">,
): string[] {
  if (!isGroupSession(sessionKey) || !deps.config.behavior.participant_roster) return [];
  const handles = isSmsSession(sessionKey)
    ? (deps.sms?.groupInfo(chatIdFromKey(sessionKey))?.participants ?? [])
    : getGroupParticipants(deps.chatDb, chatGuid);
  return formatParticipantList(handles, deps.contacts);
}

/**
 * What a cold wake-up is shown about the conversation it lands in: the
 * group's roster and the recent thread. The roster is the part a reminder
 * written days earlier cannot carry for itself. On 2026-10-01 a scheduled
 * group reminder addressed someone who had only been talked ABOUT ("Trey,
 * secure your weird eggs") because its wake-up had the thread but not the
 * list of who was actually there.
 */
export function wakeThread(
  sessionKey: SessionKey,
  chatGuid: string,
  deps: ThreadDeps,
  sinceMs?: number,
): WakeThread {
  return {
    participants: groupRoster(sessionKey, chatGuid, deps),
    lines: recentThreadLines(sessionKey, chatGuid, deps, sinceMs),
  };
}

/**
 * The nudge shown on the single coalesced turn we run per chat after the daemon was DOWN.
 * Frames recovery the way a person experiences it: a phone that died, just got power, and is
 * flooded with texts. They scan it all and reply naturally to what still matters — they do NOT
 * fire off a separate reply to every message. That's the behavior we want here.
 */
export function buildDowntimeNudge(messageCount: number, downtimeMs: number): string {
  const span = formatDuration(downtimeMs);
  return [
    `[you were offline ~${span}] You just came back online after being down — like a phone that died and finally got power back. While you were gone, ${messageCount} message${messageCount === 1 ? "" : "s"} piled up in this chat.`,
    `Catch up the way a person does with a flood of texts: read what was said (call \`catch_me_up\` for the full picture, including media), then send AT MOST ONE reply — only to what genuinely still needs a response. It is completely fine, and usually right, to stay SILENT if the moment passed or it was just chatter.`,
    `Do NOT reply to messages one-by-one. Do NOT re-explain your absence beyond a quick aside, if at all. Especially in a group chat: a single natural catch-up message, or none, is correct. Never spam.`,
  ].join("\n");
}

function buildCatchUpNudge(messageCount: number, msSinceSpoke: number): string {
  const span = formatDuration(msSinceSpoke);
  return [
    `[heads-up] It's been ${span} since you last spoke in this chat and ${messageCount} message${messageCount === 1 ? "" : "s"} have piled up. Before composing a reply, strongly consider calling \`catch_me_up\` — it'll read everything (including media) and return a structured recap in ~5–15s, so you can respond with the full picture instead of guessing. Skip this only if the inbound is clearly self-contained and doesn't reference anything from the gap.`,
  ].join("\n");
}

function countDistinctSpeakers(lines: { fromHandle: string; fromMe: boolean }[]): number {
  const set = new Set<string>();
  for (const l of lines) set.add(l.fromMe ? "me" : l.fromHandle);
  return set.size;
}

function classifyInvocation(args: {
  inboundBatch: InboundMessage[];
  isolatedFromActive: boolean;
  activeMs: number;
  activeCount: number;
  distinctSpeakers: number;
  botSpokeInActive: boolean;
  identityNames: string[];
}): "direct" | "mid_thread" | "passing_reference" | "cold" {
  const text = args.inboundBatch.map((m) => m.text).join("\n");
  if (isPassingReference(text, args.identityNames)) return "passing_reference";
  if (args.isolatedFromActive || args.activeCount <= 1) return "cold";
  if (args.distinctSpeakers >= 2 && !args.botSpokeInActive) return "mid_thread";
  return "direct";
}

/**
 * "Passing reference" detector. The model's name appears in the inbound
 * text, but not in any position that suggests being addressed:
 *   - no `@<name>` form
 *   - no leading `<name>, ...` or `hey <name>, ...` form
 *   - no question-mark sentence that immediately follows the name
 * Returns true only when we're confident the message is about the bot,
 * not to it. False (= treat as normal) when ambiguous.
 */
function isPassingReference(text: string, names: string[]): boolean {
  const lower = text.toLowerCase().trim();
  if (lower.length === 0) return false;
  for (const name of names) {
    const n = name.toLowerCase();
    if (new RegExp(`@${escapeRe(n)}\\b`).test(lower)) return false;
    if (new RegExp(`^(hey |ok |yo |@)?${escapeRe(n)}[,:\\s]`).test(lower)) return false;
    if (new RegExp(`\\b${escapeRe(n)}\\b[^?]*\\?`).test(lower)) return false;
  }
  return names.some((n) => new RegExp(`\\b${escapeRe(n.toLowerCase())}\\b`).test(lower));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function describeScope(args: {
  activeCount: number;
  activeSpanMs: number;
  omitted: number;
  isolatedFromActive: boolean;
  gapToInbound: number;
  botSpokeInActive: boolean;
  msSinceBotSpoke: number | null;
  distinctSpeakers: number;
  shifts: number;
}): string {
  const span = formatDuration(args.activeSpanMs);
  const speakers = args.distinctSpeakers;
  const shifts = args.shifts;

  if (args.isolatedFromActive) {
    const gap = formatDuration(args.gapToInbound);
    return `prior conversation was ${gap} ago (likely unrelated). Showing only the current thread — ${args.activeCount} msg${args.activeCount === 1 ? "" : "s"} over ${span}.`;
  }

  const lead =
    args.omitted > 0
      ? `${args.activeCount} msgs over ${span} (showing last ${args.activeCount - args.omitted})`
      : `${args.activeCount} msg${args.activeCount === 1 ? "" : "s"} over ${span}`;

  const voicePart =
    speakers >= 2 ? `, ${speakers} speakers` : speakers === 1 ? ", single speaker" : "";
  const shiftPart =
    shifts > 0 ? `, ${shifts} topic shift${shifts === 1 ? "" : "s"} (see --- gap --- markers)` : "";

  const reply =
    args.botSpokeInActive && args.msSinceBotSpoke !== null
      ? ` You last replied in this thread ${formatDuration(args.msSinceBotSpoke)} ago.`
      : speakers >= 2
        ? " You haven't replied in this thread yet."
        : "";

  return `${lead}${voicePart}${shiftPart}.${reply}`;
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}

/** Window for surfacing tapbacks on the bot's messages — recent enough to be
 *  worth noting, short enough that an old reaction doesn't reappear in the
 *  envelope turn after turn. */
const REACTION_WINDOW_MS = 3 * 3_600_000;

export function buildReactionLines(key: SessionKey, deps: Deps): string[] {
  const { chatDb, contacts } = deps;
  let guids: string[];
  try {
    guids = chatGuidsForSession(key, chatDb, contacts);
  } catch {
    return [];
  }
  const items = recentReactionsToMe(chatDb, guids, {
    sinceMs: Date.now() - REACTION_WINDOW_MS,
    limit: 5,
  });
  if (items.length === 0) return [];
  return items.map((r) => {
    const who = contacts.label(r.reactorHandle) ?? (r.reactorHandle || "someone");
    const d = new Date(r.atMs);
    const when = `${d.toLocaleDateString("en-US", { weekday: "short" })} ${d
      .getHours()
      .toString()
      .padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
    const snippet = r.targetText.trim().replace(/\s+/g, " ");
    const quoted = snippet
      ? `"${snippet.length > 70 ? `${snippet.slice(0, 70)}…` : snippet}"`
      : "(an earlier message)";
    return `  ${when} ${who} ${r.glyph} ${quoted}`;
  });
}

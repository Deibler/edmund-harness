import type { HeldText, SmsStore } from "./store.ts";

/**
 * Telling the operator that a text was held.
 *
 * A text from a number that is not admitted is kept (`SmsStore.hold`) and the
 * operator's own conversation is woken with what came, so the assistant says
 * who texted and can be told to let them in (`sms_admit`). Nothing here sends
 * anything to the person who texted.
 *
 * People send in bursts: five photos and then the sentence about them, twelve
 * minutes end to end. So a sender is reported once they have been quiet for
 * `HELD_QUIET_MS`, or once their oldest unreported text is `HELD_MAX_WAIT_MS`
 * old, whichever is first. And a run of unknown numbers must not wake the
 * operator's chat once each: reports are at least `HELD_NOTICE_GAP_MS` apart,
 * and one report carries every sender that is ready.
 *
 * What has been reported is a column on the held row, not a timer: a restart
 * between a text and its report reports it at the next start.
 */
export const HELD_QUIET_MS = 90_000;
export const HELD_MAX_WAIT_MS = 5 * 60_000;
export const HELD_NOTICE_GAP_MS = 10 * 60_000;
/** Senders named in one report; the rest are counted and listed by `sms_held`. */
const MAX_SENDERS_PER_NOTICE = 5;
const MAX_TEXTS_PER_SENDER = 8;
const MAX_BODY_CHARS = 300;

export type HeldDue = {
  /** Unreported texts to report now, grouped by sender, oldest first. */
  due: HeldText[][];
  /** When to look again, or null when nothing is waiting. */
  nextCheckMs: number | null;
};

export function dueHeldNotices(held: HeldText[], now: number, lastNoticeMs: number): HeldDue {
  const bySender = new Map<string, HeldText[]>();
  for (const t of held) {
    if (t.notifiedMs !== null) continue;
    const list = bySender.get(t.handle);
    if (list) list.push(t);
    else bySender.set(t.handle, [t]);
  }
  if (bySender.size === 0) return { due: [], nextCheckMs: null };

  const ready: HeldText[][] = [];
  let soonest = Number.POSITIVE_INFINITY;
  for (const texts of bySender.values()) {
    const oldest = texts[0]!.atMs;
    const newest = texts[texts.length - 1]!.atMs;
    const readyAt = Math.min(newest + HELD_QUIET_MS, oldest + HELD_MAX_WAIT_MS);
    if (readyAt <= now) ready.push(texts);
    else soonest = Math.min(soonest, readyAt);
  }
  const gapOpensAt = lastNoticeMs + HELD_NOTICE_GAP_MS;
  if (ready.length === 0) return { due: [], nextCheckMs: soonest };
  if (gapOpensAt > now) return { due: [], nextCheckMs: gapOpensAt };

  ready.sort((a, b) => a[0]!.atMs - b[0]!.atMs);
  const due = ready.slice(0, MAX_SENDERS_PER_NOTICE);
  const left = ready.length > due.length || Number.isFinite(soonest);
  return { due, nextCheckMs: left ? now + HELD_NOTICE_GAP_MS : null };
}

export type HeldSender = {
  handle: string;
  /** A name the operator's books or a conversation has for the number. */
  label: string | null;
  texts: HeldText[];
};

/** One held text as a line: when it came and what it said. */
function heldLine(t: HeldText, timeZone?: string): string {
  const when = new Date(t.atMs).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(timeZone ? { timeZone } : {}),
  });
  const body = t.body.trim();
  const said = body
    ? `"${body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS)}…` : body}"`
    : "(no words: a photo or other attachment)";
  return `  - ${when}: ${said}`;
}

export function heldSenderBlock(s: HeldSender, timeZone?: string): string[] {
  const who = s.label && s.label !== s.handle ? `${s.label}, ${s.handle}` : s.handle;
  const shown = s.texts.slice(-MAX_TEXTS_PER_SENDER);
  const earlier = s.texts.length - shown.length;
  return [
    `${who} (${s.texts.length} text${s.texts.length === 1 ? "" : "s"}):`,
    ...(earlier > 0 ? [`  - (${earlier} earlier not shown; \`sms_held()\` lists them)`] : []),
    ...shown.map((t) => heldLine(t, timeZone)),
  ];
}

/**
 * The system event that wakes the operator's conversation. It says what
 * happened and the one call that changes it; what to say is the model's.
 */
export function heldNoticeText(senders: HeldSender[], opts: { timeZone?: string } = {}): string {
  const one = senders.length === 1;
  const lines = [
    "[Text-message line · held texts]",
    "",
    one
      ? "Someone texted your text-message (SMS) number and was not answered: the number is not in the address book and has no tie to the line, so its texts are being held."
      : `${senders.length} numbers texted your text-message (SMS) number and were not answered: none is in the address book or has a tie to the line, so their texts are being held.`,
    "",
  ];
  for (const s of senders) lines.push(...heldSenderBlock(s, opts.timeZone), "");
  lines.push(
    "Tell the person you are talking to who texted and what they said, and ask whether to let them in.",
    one
      ? `If yes, call \`sms_admit(handle)\` with ${senders[0]!.handle}: the held texts are handed to the conversation with that number, which answers them, and later texts from it go straight through.`
      : "For each one they say yes to, call `sms_admit(handle)`: the held texts are handed to the conversation with that number, which answers them, and later texts from it go straight through.",
    "If no, do nothing: nothing was sent to the number, and what it sends stays held for 30 days. If it looks like spam, say so in a line and leave it.",
  );
  return lines.join("\n");
}

/** What the transcript shows for a held text that had no words. */
const HELD_ATTACHMENT_MARK = "[photo or other attachment]";

/**
 * Move a sender's held texts into the transcript, at the times they came,
 * and stop holding them. Called when the sender is let in, and when a text
 * from them arrives after they were admitted some other way: either way the
 * conversation's history then shows what they said while nobody answered.
 */
export function foldHeldIntoTranscript(
  store: Pick<SmsStore, "held" | "record" | "dropHeld">,
  handle: string,
): HeldText[] {
  const texts = store.held(handle);
  for (const t of texts) {
    store.record({
      conversation: t.handle,
      direction: "in",
      fromHandle: t.handle,
      body: t.body.trim() || HELD_ATTACHMENT_MARK,
      messageSid: t.messageSid,
      atMs: t.atMs,
    });
  }
  store.dropHeld(texts.map((t) => t.messageSid));
  return texts;
}

/**
 * The system event that hands released texts to the conversation with the
 * person who sent them. The history that turn reads already shows the texts
 * (`foldHeldIntoTranscript`); this says why they are only being answered now.
 */
export function heldReleaseText(args: {
  sender: HeldSender;
  /** Files of theirs that were fetched, as paths this conversation can read. */
  files: string[];
  /** Attachments that could not be fetched. */
  missed: number;
  timeZone?: string;
}): string {
  const { sender, files, missed } = args;
  const lines = [
    "[Text-message line · held texts released]",
    "",
    "The person in this conversation texted this number before they had been let in, so nothing was answered. They have been let in now. What they sent, oldest first:",
    "",
    ...heldSenderBlock(sender, args.timeZone),
    "",
  ];
  if (files.length > 0) {
    lines.push(
      `${files.length} file${files.length === 1 ? "" : "s"} they sent ${files.length === 1 ? "is" : "are"} here (images are also shown to you above):`,
      ...files.map((f) => `  - ${f}`),
      "",
    );
  }
  if (missed > 0) {
    lines.push(
      `${missed} attachment${missed === 1 ? "" : "s"} they sent could not be fetched. If it matters, ask them to send it again.`,
      "",
    );
  }
  lines.push(
    "Answer them now, in this conversation, as you would have then. If some of it is days old, say so in a few words instead of answering as if it had just arrived.",
  );
  return lines.join("\n");
}

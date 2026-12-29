import type { ChatDb } from "../../../src/imessage/db.ts";
import { decodeMessageText } from "../../../src/imessage/decode.ts";
import type { HistoryLine } from "../../../src/imessage/history.ts";
import { isBlocked } from "../../../src/sessions/blocked.ts";
import { normalizeHandle } from "../../../src/sessions/key.ts";
import type { SmsStore } from "../../../src/sms/store.ts";
import type { ApprovalAction } from "./store.ts";

/**
 * Whether the approver said yes, read from the record of the conversation
 * the ask went to and nowhere else: chat.db for Messages, with what was said
 * in the same conversation on the website, and the SMS store for a group text.
 *
 * The model never reports an approval; it cannot, because the only thing
 * that counts is a message in that record, from an approver's handle, in
 * the chat the ask went to, after the ask. A short plain answer ("yes", "go
 * ahead", "ok print it") or a like/love tapback on the ask is a yes.
 * Anything hedged ("yes but swap the blue first", "is it PLA?") is not a
 * decision either way, and the conversation carries on until there is one.
 *
 * A yes answers the last thing that was asked. So once Edmund has asked
 * something else in the chat after the ask, only a reply that says yes or
 * no and nothing more is taken as the answer to the ask: "yes, the blue one"
 * is then an answer to his question, not the go-ahead for the print.
 * Measured on 135 answered asks (2026-12-02): 18 had such a question in
 * between, and about half of those were read as decisions they were not.
 *
 * The two lines are not equally sure of who is writing. Messages knows the
 * sender's account; a text carries only the number the carrier reports.
 * That is why letting someone approve their own prints (`grant`) is
 * answered in Messages only.
 */

export type Verdict = "approve" | "decline";

export type Decision = {
  verdict: Verdict;
  by: string;
  text: string;
  ms: number;
  guid: string;
};

// A phrase comes before any word it begins with, so taking the yes out of a
// reply (isBareReply) takes the whole phrase.
const APPROVE =
  /\b(yes|yep|yeah|yea|yup|ya|sure|ok|okay|k|go ahead|go for it|go|approved?|lgtm|do it|print it|send it|start it|run it|sounds good|let'?s go|fire away|you may|green light|resume it)\b|👍|👌|✅/u;
const DECLINE =
  /\b(no|nope|nah|don'?t|do not|not yet|not now|wait|hold off|hold|stop|cancel|later|hang on|negative|keep going|leave it)\b|👎|❌/u;
const HEDGE = /\b(but|first|after|once|until|when|if|unless|before|instead)\b|\?/;
/** For a plate check: saying the plate is clear is the yes; saying something is on it is the no. */
const PLATE_YES =
  /\b(all clear|it'?s clear|looks clear|clear|empty|clean|all good|good to go|nothing on it)\b/g;
const PLATE_NO = /\b(not|isn'?t|aren'?t|something|stuff|still|there'?s an?)\b/;
/** For a filament check: saying the spools are right and loaded is the yes; anything missing or wrong is the no. */
const FILAMENT_YES =
  /\b(all loaded|it'?s loaded|they'?re loaded|loaded|correct|that'?s right|all set|all good|good to go|ready)\b/g;
const FILAMENT_NO = /\b(not|isn'?t|aren'?t|wrong|empty|out of|ran out|missing|different)\b/;

/** To a cancel, saying to print it or keep it going is the no. */
const KEEP_PRINTING =
  /\b(?:try |keep |go on |carry on )?(?:print|start|run|resume|continue)(?:ing)?(?: it| the print)?\b/g;
/** Words that add nothing to a yes or a no. */
const FILLER = /\b(please|pls|thanks|thank you|thank|you|it|that|this|now|the|print|printing)\b/g;
const every = (re: RegExp) =>
  new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The reply with the action's own way of saying yes turned into the word. */
function inTermsOfYes(t: string, action: ApprovalAction): string {
  // For a cancel, "cancel it" and "stop" are the yes; for a plate check, "clear";
  // for a filament check, "loaded".
  if (action === "cancel")
    return t
      .replace(/\b(cancel|stop|kill)( it| the print)?\b/g, " yes ")
      .replace(KEEP_PRINTING, " no ");
  if (action === "plate") return t.replace(PLATE_YES, " yes ");
  if (action === "filament") return t.replace(FILAMENT_YES, " yes ");
  return t;
}

/**
 * True when a reply says yes or no and nothing else: "Yes", "ok print it",
 * "yes please, thanks", "yes <the assistant's name>". Anything left over
 * ("yes, the blue one") means the yes was to something.
 */
export function isBareReply(text: string, action: ApprovalAction, names: string[] = []): boolean {
  let t = inTermsOfYes(text.trim().toLowerCase().replace(/[’]/g, "'"), action);
  t = t.replace(every(APPROVE), " ").replace(every(DECLINE), " ");
  for (const name of names) {
    const n = name.trim().toLowerCase();
    if (n) t = t.replace(new RegExp(`\\b${escaped(n)}\\b`, "g"), " ");
  }
  return !/[\p{L}\p{N}]/u.test(t.replace(FILLER, " "));
}

/**
 * A plain yes or no to the ask, or null when the reply is not a decision.
 * With `bareOnly`, a reply that says anything besides the yes or no is not
 * one either (see isBareReply); `names` are what the assistant is called.
 */
export function classifyReply(
  text: string,
  action: ApprovalAction,
  opts: { bareOnly?: boolean; names?: string[] } = {},
): Verdict | null {
  const t = text.trim().toLowerCase().replace(/[’]/g, "'");
  if (!t) return null;
  if (t.split(/\s+/).length > 12) return null;
  if (HEDGE.test(t)) return null;
  if (opts.bareOnly && !isBareReply(text, action, opts.names)) return null;
  if (action === "plate" && PLATE_NO.test(t)) return "decline";
  if (action === "filament" && FILAMENT_NO.test(t)) return "decline";
  const stripped = inTermsOfYes(t, action);
  const yes = APPROVE.test(stripped);
  const no = DECLINE.test(stripped);
  if (yes && !no) return "approve";
  if (no && !yes) return "decline";
  return null;
}

const APPLE_EPOCH_MS = 978_307_200_000;
const toAppleNs = (ms: number) => (ms - APPLE_EPOCH_MS) * 1_000_000;
const fromApple = (d: number) =>
  d > 1e14 ? Math.floor(d / 1_000_000) + APPLE_EPOCH_MS : d * 1000 + APPLE_EPOCH_MS;

/** A tapback's target guid comes as "p:0/<guid>" or "bp:<guid>". */
export function tapbackTarget(assoc: string): string {
  return assoc.replace(/^(p:\d+\/|bp:)/, "");
}

const REPLIES_SQL = `
  SELECT m.guid AS guid, m.text AS text, m.attributedBody AS body, m.date AS date,
         h.id AS handle, m.associated_message_type AS atype, m.associated_message_guid AS aguid
  FROM message m
  JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  JOIN chat c ON c.ROWID = cmj.chat_id
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  WHERE c.guid = ? AND m.is_from_me = 0 AND m.date > ?
  ORDER BY m.date ASC
  LIMIT 200`;

/** What a decision needs of the text-message line's record of a conversation. */
export type SmsRecord = {
  /** Everything said in the conversation after a moment, by anyone, oldest first. */
  after(
    conversation: string,
    afterMs: number,
  ): { sid: string; fromMe: boolean; handle: string; body: string; atMs: number }[];
};

/** The SMS store, read the way a decision reads it. */
export function smsRecord(store: Pick<SmsStore, "threadRange">): SmsRecord {
  return {
    after: (conversation, afterMs) =>
      store.threadRange(conversation, afterMs + 1, Number.MAX_SAFE_INTEGER, 1000).map((r) => ({
        sid: r.messageSid ?? `sms-row-${r.id}`,
        fromMe: r.fromMe,
        handle: r.fromHandle,
        body: r.body,
        atMs: r.atMs,
      })),
  };
}

const SMS_CHAT = "sms:";
/** True for the chat guid of a conversation on the text-message line. */
export function isSmsChat(chatGuid: string): boolean {
  return chatGuid.startsWith(SMS_CHAT);
}

type Ask = {
  chatGuid: string;
  askedMs: number;
  askGuid: string;
  action: ApprovalAction;
  /** What the ask said. A reaction sent as a text is tied to the ask by the words it quotes. */
  askText?: string;
};

/**
 * The first decision an approver made on this ask, or null. This reads the
 * record itself, past the gate, so it leaves out who is blocked. Tapbacks count
 * only on the ask itself (or, when its guid was never found, on a message
 * Edmund sent at or after the ask).
 *
 * An ask that went to a group text is answered there, and read from
 * `opts.sms`. Without that record there is no decision. `opts.names` are
 * what the assistant is called, so "yes <name>" is still a plain yes.
 */
export function findDecision(
  chatDb: ChatDb,
  ask: Ask,
  named: string[],
  opts: { sms?: SmsRecord | null; names?: string[] } = {},
): Decision | null {
  const approvers = named.filter((handle) => !isBlocked(handle));
  if (isSmsChat(ask.chatGuid)) return findSmsDecision(opts.sms ?? null, ask, approvers, opts.names);
  // The same conversation goes on on the website, and the ask is shown there too.
  const website = (chatDb.side?.before(ask.chatGuid, Number.MAX_SAFE_INTEGER, 200) ?? []).filter(
    (l) => l.timestampMs > ask.askedMs,
  );
  const askedElse = questionsSince(ask, [
    ...chatDb
      .query<{ guid: string; text: string | null; body: Uint8Array | null; date: number }>(SAID_SQL)
      .all(ask.chatGuid, toAppleNs(ask.askedMs))
      .map((r) => ({ id: r.guid, text: decodeMessageText(r.text, r.body), ms: fromApple(r.date) })),
    ...website
      .filter((l) => l.fromMe)
      .map((l) => ({ id: l.msgGuid ?? "", text: l.text, ms: l.timestampMs })),
  ]);
  const allowed = new Set(approvers.map(normalizeHandle));
  const texted = findTextedDecision(chatDb, ask, allowed, askedElse, opts.names);
  const typed = findTypedDecision(website, ask, allowed, askedElse, opts.names);
  return typed && (!texted || typed.ms < texted.ms) ? typed : texted;
}

/** The first decision written on the website, or null. */
function findTypedDecision(
  lines: readonly HistoryLine[],
  ask: Ask,
  allowed: ReadonlySet<string>,
  askedElse: (byMs: number) => boolean,
  names?: string[],
): Decision | null {
  // Letting someone approve their own prints is answered in Messages only.
  if (ask.action === "grant") return null;
  for (const { fromMe, fromHandle, text, timestampMs: ms, msgGuid: guid } of lines) {
    const by = normalizeHandle(fromHandle);
    if (fromMe || !allowed.has(by)) continue;
    const verdict = classifyReply(text, ask.action, { bareOnly: askedElse(ms), names });
    if (verdict) return { verdict, by, text, ms, guid: guid ?? "" };
  }
  return null;
}

/** The first decision texted, or given as a tapback, or null. */
function findTextedDecision(
  chatDb: ChatDb,
  ask: Ask,
  allowed: ReadonlySet<string>,
  askedElse: (byMs: number) => boolean,
  names?: string[],
): Decision | null {
  const rows = chatDb
    .query<{
      guid: string;
      text: string | null;
      body: Uint8Array | null;
      date: number;
      handle: string | null;
      atype: number | null;
      aguid: string | null;
    }>(REPLIES_SQL)
    .all(ask.chatGuid, toAppleNs(ask.askedMs));
  for (const r of rows) {
    const by = normalizeHandle(r.handle ?? "");
    if (!allowed.has(by)) continue;
    const ms = fromApple(r.date);
    const atype = r.atype ?? 0;
    if (atype >= 2000 && atype <= 2005) {
      const target = tapbackTarget(r.aguid ?? "");
      if (!isTheAsk(chatDb, target, ask)) continue;
      if (atype === 2000 || atype === 2001) {
        return {
          verdict: "approve",
          by,
          text: atype === 2000 ? "(loved the ask)" : "(liked the ask)",
          ms,
          guid: r.guid,
        };
      }
      if (atype === 2002)
        return { verdict: "decline", by, text: "(disliked the ask)", ms, guid: r.guid };
      continue;
    }
    if (atype !== 0) continue;
    const text = decodeMessageText(r.text, r.body);
    const verdict = classifyReply(text, ask.action, { bareOnly: askedElse(ms), names });
    if (verdict) return { verdict, by, text, ms, guid: r.guid };
  }
  return null;
}

/** What Edmund himself said in a chat after a moment. */
const SAID_SQL = `
  SELECT m.guid AS guid, m.text AS text, m.attributedBody AS body, m.date AS date
  FROM message m
  JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  JOIN chat c ON c.ROWID = cmj.chat_id
  WHERE c.guid = ? AND m.is_from_me = 1 AND m.date > ?
    AND COALESCE(m.associated_message_type, 0) = 0
  ORDER BY m.date ASC
  LIMIT 200`;

/**
 * Whether Edmund had asked something else, after the ask, by a given moment.
 * The ask's own words are not something else, however many bubbles or texts
 * they went out as.
 */
function questionsSince(
  ask: Ask,
  said: { id: string; text: string; ms: number }[],
): (byMs: number) => boolean {
  const askWords = plain(ask.askText ?? "");
  const times = said
    .filter((s) => s.ms > ask.askedMs && s.text.includes("?"))
    .filter((s) => !(ask.askGuid && s.id === ask.askGuid))
    .filter((s) => !(plain(s.text) && askWords.includes(plain(s.text))))
    .map((s) => s.ms);
  return (byMs) => times.some((ms) => ms < byMs);
}

/**
 * A reaction as it arrives over SMS: a text that names the reaction and
 * quotes what was reacted to ('Liked "…"', 'Reacted 👍 to "…"', 'Loved an
 * image'). Null for anything else, which is read as the sender's own words.
 */
const SMS_REACTION_VERBS =
  /^(liked|loved|disliked|laughed at|emphasi[sz]ed|questioned)\s+(?:([“"])|an?\s+(?:image|photo|picture|video|movie|attachment|audio message|sticker|link|contact|location)\b)/iu;
const SMS_REACTED = /^reacted\s+(\S+)\s+to\s/iu;
const SMS_REMOVED = /^removed\s+an?\s+.+?\s+from\s/iu;

export function smsReaction(
  body: string,
): { kind: "like" | "love" | "dislike" | "other"; quote: string } | null {
  const t = body.trim();
  const quoted = (rest: string) => {
    const open = rest.search(/[“"]/u);
    return open < 0 ? "" : rest.slice(open + 1).replace(/[”"]\s*$/u, "");
  };
  if (SMS_REMOVED.test(t)) return { kind: "other", quote: quoted(t) };
  const reacted = SMS_REACTED.exec(t);
  if (reacted) {
    const mark = reacted[1]!;
    const kind = /^👍/u.test(mark)
      ? "like"
      : /^(❤|♥)/u.test(mark)
        ? "love"
        : /^👎/u.test(mark)
          ? "dislike"
          : "other";
    return { kind, quote: quoted(t.slice(reacted[0].length - 1)) };
  }
  const verb = SMS_REACTION_VERBS.exec(t);
  if (!verb) return null;
  const word = verb[1]!.toLowerCase();
  const kind =
    word === "liked"
      ? "like"
      : word === "loved"
        ? "love"
        : word === "disliked"
          ? "dislike"
          : "other";
  return { kind, quote: verb[2] ? quoted(t) : "" };
}

/** Letters and digits only, so punctuation a carrier or a phone changed does not matter. */
const plain = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** A quote counts as the ask when it is a real stretch of the ask's own words. */
const QUOTE_MIN = 20;
function quotesTheAsk(quote: string, askText: string): boolean {
  const q = plain(quote.replace(/(…|\.\.\.)\s*$/u, ""));
  return q.length >= QUOTE_MIN && plain(askText).includes(q);
}

function findSmsDecision(
  sms: SmsRecord | null,
  ask: Ask,
  approvers: string[],
  names?: string[],
): Decision | null {
  // Letting someone approve their own prints is answered in Messages only.
  if (!sms || ask.action === "grant") return null;
  const allowed = new Set(approvers.map(normalizeHandle));
  const rows = sms.after(ask.chatGuid.slice(SMS_CHAT.length), ask.askedMs);
  const askedElse = questionsSince(
    ask,
    rows.filter((r) => r.fromMe).map((r) => ({ id: r.sid, text: r.body, ms: r.atMs })),
  );
  for (const r of rows) {
    // What Edmund sent is never an answer, whatever it says.
    if (r.fromMe) continue;
    const by = normalizeHandle(r.handle);
    if (!allowed.has(by) || r.atMs <= ask.askedMs) continue;
    // A reaction is never read as words: 'Reacted 👍 to an image' is not a
    // yes to a print. Like a tapback, it counts only on the ask.
    const reaction = smsReaction(r.body);
    if (reaction) {
      if (!quotesTheAsk(reaction.quote, ask.askText ?? "")) continue;
      if (reaction.kind === "like" || reaction.kind === "love") {
        return {
          verdict: "approve",
          by,
          text: reaction.kind === "love" ? "(loved the ask)" : "(liked the ask)",
          ms: r.atMs,
          guid: r.sid,
        };
      }
      if (reaction.kind === "dislike")
        return { verdict: "decline", by, text: "(disliked the ask)", ms: r.atMs, guid: r.sid };
      continue;
    }
    const verdict = classifyReply(r.body, ask.action, { bareOnly: askedElse(r.atMs), names });
    if (verdict) return { verdict, by, text: r.body, ms: r.atMs, guid: r.sid };
  }
  return null;
}

function isTheAsk(
  chatDb: ChatDb,
  target: string,
  ask: { askedMs: number; askGuid: string },
): boolean {
  if (!target) return false;
  if (ask.askGuid) return target === ask.askGuid;
  const row = chatDb
    .query<{ from_me: number; date: number }>(
      "SELECT is_from_me AS from_me, date FROM message WHERE guid = ? LIMIT 1",
    )
    .get(target);
  return !!row && row.from_me === 1 && fromApple(row.date) >= ask.askedMs - 5_000;
}

/** The guid of the ask Edmund just sent, found by its text in the chat it went to. */
export function findAskGuid(
  chatDb: ChatDb,
  chatGuid: string,
  sinceMs: number,
  snippet: string,
): string {
  const rows = chatDb
    .query<{ guid: string; text: string | null; body: Uint8Array | null }>(
      `SELECT m.guid AS guid, m.text AS text, m.attributedBody AS body
       FROM message m JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
       JOIN chat c ON c.ROWID = cmj.chat_id
       WHERE c.guid = ? AND m.is_from_me = 1 AND m.date >= ?
       ORDER BY m.date DESC LIMIT 20`,
    )
    .all(chatGuid, toAppleNs(sinceMs - 5_000));
  const needle = snippet.trim().slice(0, 40).toLowerCase();
  for (const r of rows) {
    if (decodeMessageText(r.text, r.body).toLowerCase().includes(needle)) return r.guid;
  }
  return "";
}

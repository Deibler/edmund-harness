import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config/config.ts";
import type { ChatDb } from "../imessage/db.ts";
import { decodeMessageText } from "../imessage/decode.ts";
import { getRecentMessages } from "../imessage/history.ts";
import { getGroupParticipants } from "../imessage/participants.ts";
import { lookupReplyContext } from "../imessage/reply-lookup.ts";
import type { InboundMessage, UnnamedWake } from "../imessage/types.ts";
import { type JevQuestion, askJev } from "../jev/client.ts";
import { log } from "../util/log.ts";
import { gateInbound, isAssistantMentioned } from "./allowlist.ts";

/**
 * The missed-name check for groups. A group message that doesn't say the
 * assistant's name is dropped by the gate, yet some are plainly for him: a
 * follow-up in a conversation he is in, a swipe-reply to his message, his
 * name misspelled. Code picks those candidates; small decision models judge
 * whether each one is for him; the assistant, once woken, decides whether to
 * answer.
 *
 * Measured 2026-09-24 over 90 days of group traffic: 32 times a sender had to
 * point at an ignored message with a bare "<name>^", 31 of them within five
 * minutes of the assistant speaking.
 *
 * The approach, the measurements behind each threshold, and how to
 * recalibrate are in docs/group-addressing.md.
 */

/** Bump when the questions, criteria, state shape or the way answers become a
 *  score change: scores shift with each, and the measured rates in
 *  data/evals/addressing/calibration-<version>.json belong to one of them. */
export const ADDRESS_QUESTIONS_VERSION = "2026-12-30.1";

/** What a lone answer must score when another model was asked and gave none.
 *  One model alone is wrong more often: at 0.8 either of the two defaults
 *  woke him wrongly no more than 8 times in 469 (2026-12-30). */
const LONE_ANSWER_THRESHOLD = 0.8;

export type CandidateReason = UnnamedWake["reason"];

/** How far an un-named streak has run: his wakes after the last message
 *  that named him or swipe-replied to him. */
export type Streak = {
  /** Wakes already in the streak, before this message. */
  count: number;
  /** Sum over them of (1 - measured rate): the wrong wakes to expect. */
  expected: number;
};

/** Probability of yes for each question. */
export type AddressScores = { addressed: number; wants_reply: number };

export type AddressDecision = {
  reason: CandidateReason;
  wake: boolean;
  /** For a message soon after he spoke: how often a message with this score
   *  was really for him, and where that figure came from. */
  rate?: { value: number; source: "measured" | "model" };
  streak?: Streak;
  /** Scores alone would have woken him; the streak budget did not. */
  overBudget?: boolean;
  /** The message marked un-named, when he should be woken now: mode "on",
   *  a wake decision, and under the day's cap. */
  woken?: InboundMessage & { unnamedWake: UnnamedWake };
  /** The models' answers averaged. Absent when none of them answered. */
  scores?: AddressScores;
  /** Each model's own answers. */
  byModel?: Record<string, AddressScores>;
  /** Why no model answered, or why some of them did not. */
  error?: string;
};

export function assistantName(config: Config): string {
  const n = config.identity.names[0] ?? "assistant";
  return n.charAt(0).toUpperCase() + n.slice(1);
}

export function addressQuestions(name: string): Record<string, JevQuestion> {
  return {
    addressed: {
      type: "noul",
      instructions: `Is \`latestMessage\` said to ${name}?`,
      criteria: {
        true: {
          what: `The sender is talking to ${name}: asking him something, answering or arguing with something he said, giving him instructions or information for a task he is doing, or reacting to him directly. His name may be missing or misspelled.`,
          examples: [
            "(right after he asked for a budget) I'm thinking 600 or cheaper",
            "(after his report) Also I count 21 teams, not 22",
            "OK, go ahead and tell one or two jokes",
          ],
        },
        false: {
          what: `The sender is talking to other people in the chat, or to nobody in particular: banter, reactions, plans between friends, or talking ABOUT ${name} rather than to him. Or it opens with the name of someone else in the chat (\`latestMessage.opensWithNameOf\`), which means it is said to that person.`,
          examples: [
            "(to a friend) Are you at the bar?",
            "Haha no way",
            `Every update makes ${name} weirder`,
            "(opens with a friend's name, right after the sender was talking to him) Sam who's playing Sunday?",
          ],
        },
      },
    },
    wants_reply: {
      type: "noul",
      instructions: `Does the sender of \`latestMessage\` expect or want ${name} to reply to it or act on it?`,
      criteria: {
        true: `The sender is waiting for ${name} to answer, do something, or respond.`,
        false: `No reply from ${name} is expected: the message is for someone else (for example it opens with another member's name, see \`latestMessage.opensWithNameOf\`), or it is a thanks, laugh or reaction that needs no answer.`,
      },
    },
  };
}

/** Optimal string alignment distance (Levenshtein plus adjacent transpositions). */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [
    i,
    ...Array(b.length).fill(0),
  ]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * A word close to one of the assistant's names ("Edmudn", "edmun", "Eemund"):
 * within two edits of a name of six letters or more, one of a name of five,
 * and never a shorter name. Two edits from a short name match everyday words:
 * from a five-letter nickname, "just" was 134 of the 161 nominations labelled by
 * 2026-12-30. This only nominates; the models decide whether the word
 * was meant as his name.
 */
export function nameLikeWord(text: string, names: string[]): string | null {
  const long = names.map((n) => n.toLowerCase()).filter((n) => n.length >= 5);
  for (const w of text.toLowerCase().match(/[a-z]{4,}/g) ?? []) {
    if (long.some((n) => editDistance(w, n) <= (n.length >= 6 ? 2 : 1))) return w;
  }
  return null;
}

/**
 * Whose message this reacts to, or null when it is not a reaction. The watcher
 * turns a tapback into words, so one would otherwise be judged as speech.
 */
export function reactionTo(chatDb: ChatDb, rowId: number): "assistant" | "other" | null {
  const r = chatDb
    .query<{ type: number | null; target: string | null }>(
      `SELECT associated_message_type AS type, associated_message_guid AS target
         FROM message WHERE ROWID = ?`,
    )
    .get(rowId);
  if (!r?.type || r.type < 2000 || r.type > 3999) return null;
  const guid = (r.target ?? "").replace(/^(?:p:\d+\/|bp:)/, "");
  return lookupReplyContext(chatDb, guid)?.fromMe ? "assistant" : "other";
}

/** Unix ms of the assistant's last message in this chat before `beforeRowId`, or null. */
function lastAssistantMs(chatDb: ChatDb, chatGuid: string, beforeRowId: number): number | null {
  const row = chatDb
    .query<{ date_ns: number | null }>(
      `SELECT MAX(m.date) AS date_ns
         FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
        WHERE c.guid = ? AND m.is_from_me = 1 AND m.ROWID < ?`,
    )
    .get(chatGuid, beforeRowId);
  return row?.date_ns ? Math.floor(row.date_ns / 1_000_000) + 978_307_200_000 : null;
}

/** How long after he asked a question an un-named message may be the answer. */
const QUESTION_WINDOW_MS = 60 * 60_000;
/** Messages by others after his question beyond which the thread has moved on. */
const QUESTION_MAX_OTHERS = 3;

/**
 * His last message in the chat, when it asked a question within the window,
 * and how many messages others have sent since. A person answering his own
 * question rarely names him: over 30 days to 2026-10-25 such answers were
 * missed when they came more than ten minutes later, or when "wants a reply"
 * scored just under the bar, though they were said to him.
 */
function openAssistantQuestion(
  chatDb: ChatDb,
  chatGuid: string,
  beforeRowId: number,
  nowMs: number,
): { ms: number; othersSince: number } | null {
  const last = chatDb
    .query<{ rowid: number; date_ns: number; text: string | null; body: Uint8Array | null }>(
      `SELECT m.ROWID AS rowid, m.date AS date_ns, m.text AS text, m.attributedBody AS body
         FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
        WHERE c.guid = ? AND m.is_from_me = 1 AND m.ROWID < ?
          AND (m.associated_message_type IS NULL OR m.associated_message_type = 0)
        ORDER BY m.ROWID DESC LIMIT 1`,
    )
    .get(chatGuid, beforeRowId);
  if (!last) return null;
  const ms = Math.floor(last.date_ns / 1_000_000) + 978_307_200_000;
  if (nowMs - ms > QUESTION_WINDOW_MS) return null;
  const text = decodeMessageText(last.text, last.body).trim();
  const lastSentence = text.split(/(?<=[.!?])\s+/).pop() ?? "";
  if (!lastSentence.includes("?")) return null;
  const others = chatDb
    .query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
        WHERE c.guid = ? AND m.is_from_me = 0 AND m.ROWID > ? AND m.ROWID < ?
          AND (m.associated_message_type IS NULL OR m.associated_message_type = 0)`,
    )
    .get(chatGuid, last.rowid, beforeRowId);
  return { ms, othersSince: others?.n ?? 0 };
}

/** First names by handle, from the address book. */
export type Contacts = { displayName(handle: string): string | null };

/**
 * True when the message's first word is the first name of someone else in
 * the chat: "Sam who's playing Sunday?" is said to Sam. Jev is sent only the
 * fact, never the name; senders stay letters. Without it Jev had no way to
 * know "Sam" was a person here, and on 2026-09-24 it woke him for such a
 * message at 0.86 because the sender had just been talking to him.
 */
export function opensWithOtherMember(
  msg: InboundMessage,
  chatDb: ChatDb,
  contacts: Contacts | undefined,
  config: Config,
): boolean {
  if (!contacts || !msg.isGroup) return false;
  const first =
    msg.text
      .trim()
      .split(/[\s,.!?:;]+/)[0]
      ?.toLowerCase() ?? "";
  if (first.length < 3) return false;
  const own = new Set(config.identity.names.map((n) => n.toLowerCase()));
  return getGroupParticipants(chatDb, msg.chatGuid)
    .filter((h) => h !== msg.fromHandle)
    .some((h) => {
      const n = (contacts.displayName(h) ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      return n.length >= 3 && !own.has(n) && n === first;
    });
}

const ENGAGED_SQL = `
  SELECT m.ROWID AS row_id, m.text AS text, m.attributedBody AS attributed_body,
         p.is_from_me AS parent_from_me
    FROM message m
    JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
    JOIN chat c ON c.ROWID = cmj.chat_id
    LEFT JOIN message p ON p.guid = m.thread_originator_guid
   WHERE c.guid = ? AND m.ROWID < ? AND m.is_from_me = 0
     AND (m.associated_message_type IS NULL OR m.associated_message_type = 0)
   ORDER BY m.ROWID DESC
   LIMIT 200`;

/**
 * Row id of the last message before `beforeRowId` in which someone addressed
 * him on purpose: said his name, or swipe-replied to one of his messages. An
 * un-named streak starts after it. 0 when none is in the last 200.
 */
export function lastEngagedRow(
  chatDb: ChatDb,
  chatGuid: string,
  beforeRowId: number,
  config: Config,
): number {
  const names = config.identity.names;
  const rows = chatDb
    .query<{
      row_id: number;
      text: string | null;
      attributed_body: Uint8Array | null;
      parent_from_me: number | null;
    }>(ENGAGED_SQL)
    .all(chatGuid, beforeRowId);
  for (const r of rows) {
    if (r.parent_from_me === 1) return r.row_id;
    if (isAssistantMentioned(decodeMessageText(r.text, r.attributed_body), names)) return r.row_id;
  }
  return 0;
}

/** One band of the measured table: of `n` labelled messages soon after he
 *  spoke with a score in [from, to), `yes` were really for him. */
export type RateBand = { from: number; to: number; n: number; yes: number; rate: number };
export type Calibration = { version: string; models: string[]; bands: RateBand[] };

/**
 * The table the calibration script writes: tenth-wide bands of the score, each
 * rate smoothed as (yes + 1) / (n + 2) so a small band never claims certainty.
 */
export function rateBands(rows: { score: number; forHim: boolean }[]): RateBand[] {
  const bands: RateBand[] = [];
  for (let i = 0; i < 10; i++) {
    const from = i / 10;
    const to = (i + 1) / 10;
    const inBand = rows.filter(
      (r) => r.score >= from && (r.score < to || (i === 9 && r.score <= 1)),
    );
    const yes = inBand.filter((r) => r.forHim).length;
    bands.push({ from, to, n: inBand.length, yes, rate: (yes + 1) / (inBand.length + 2) });
  }
  return bands;
}

/**
 * How often a message with this score was really for him. The scores are a
 * steep S-curve, not a probability, so the measured band decides, and the score
 * itself is used only where nothing was measured.
 */
export function measuredRate(
  score: number,
  cal: Calibration | null,
): { value: number; source: "measured" | "model" } {
  const band = cal?.bands.find(
    (b) => score >= b.from && (score < b.to || (b.to >= 1 && score <= 1)),
  );
  if (band && band.n > 0) return { value: band.rate, source: "measured" };
  return { value: score, source: "model" };
}

/** The measured table for the current wording and these models, or null when
 *  there is none: another model's scores say nothing about these. */
export function loadCalibration(dataDir: string, models: string[]): Calibration | null {
  const path = join(
    dataDir,
    "evals",
    "addressing",
    `calibration-${ADDRESS_QUESTIONS_VERSION}.json`,
  );
  if (!existsSync(path)) return null;
  try {
    const f = JSON.parse(readFileSync(path, "utf8")) as Partial<Calibration> & {
      rates?: RateBand[];
    };
    if (f.version !== ADDRESS_QUESTIONS_VERSION || !Array.isArray(f.rates)) return null;
    if ([...(f.models ?? [])].sort().join() !== [...models].sort().join()) return null;
    return { version: f.version, models, bands: f.rates };
  } catch {
    return null;
  }
}

/**
 * Why this un-named group message is worth asking the models about, or null
 * when it isn't. The caller has already established that the gate rejected it
 * for not naming the assistant in a registered group.
 */
export function candidateReason(
  msg: InboundMessage,
  chatDb: ChatDb,
  config: Config,
): CandidateReason | null {
  if (!msg.isGroup || msg.fromMe || !msg.text.trim()) return null;
  // A reaction can answer his open question ("want me to send it?"). Any other
  // is not speech, and 130 of the 134 checked in three months were the other kind.
  const reaction = reactionTo(chatDb, msg.rowId);
  if (reaction === "other") return null;
  if (msg.replyToGuid && lookupReplyContext(chatDb, msg.replyToGuid)?.fromMe)
    return "reply-to-assistant";
  if (!reaction && nameLikeWord(msg.text, config.identity.names)) return "name-like";
  const question = openAssistantQuestion(chatDb, msg.chatGuid, msg.rowId, msg.timestampMs);
  if (question && question.othersSince < QUESTION_MAX_OTHERS) return "answers-question";
  if (reaction) return null;
  const last = lastAssistantMs(chatDb, msg.chatGuid, msg.rowId);
  const windowMs = config.group_addressing.window_minutes * 60_000;
  if (last !== null && msg.timestampMs - last <= windowMs) return "after-assistant";
  return null;
}

/**
 * The models' view of the moment: the last eight messages as objects, the new one in
 * its own field, and the parent when it is a swipe-reply. Senders become
 * "Person A", "Person B"; handles never leave the Mac.
 */
export function addressState(
  msg: InboundMessage,
  chatDb: ChatDb,
  config: Config,
  facts: { opensWithOtherMember?: boolean } = {},
): Record<string, unknown> {
  const name = assistantName(config);
  const alias = new Map<string, string>();
  const who = (handle: string, fromMe: boolean) => {
    if (fromMe) return name;
    if (!alias.has(handle))
      alias.set(handle, `Person ${String.fromCharCode(65 + (alias.size % 26))}`);
    return alias.get(handle)!;
  };
  const recent = getRecentMessages(chatDb, msg.chatGuid, msg.rowId, 16)
    .filter((l) => !l.isTapback)
    .slice(-8);
  const sender = who(msg.fromHandle, false);
  const parent = msg.replyToGuid ? lookupReplyContext(chatDb, msg.replyToGuid) : null;
  const last = lastAssistantMs(chatDb, msg.chatGuid, msg.rowId);
  return {
    assistant: {
      name,
      alsoCalled: config.identity.names.filter((n) => n.toLowerCase() !== name.toLowerCase()),
      description: `An AI assistant who is a member of this iMessage group chat. People talk to him by saying his name, but sometimes forget it or misspell it.`,
    },
    recentMessages: recent.map((l) => ({
      from: who(l.fromHandle, l.fromMe),
      secondsAgo: Math.max(0, Math.round((msg.timestampMs - l.timestampMs) / 1000)),
      text: l.text.slice(0, 400),
    })),
    latestMessage: {
      from: sender,
      text: msg.text.slice(0, 600),
      ...(facts.opensWithOtherMember ? { opensWithNameOf: "someone else in this chat" } : {}),
      ...(parent
        ? {
            repliesTo: {
              from: who(parent.fromHandle, parent.fromMe),
              text: parent.text.slice(0, 400),
            },
          }
        : {}),
    },
    secondsSinceAssistantSpoke:
      last === null ? null : Math.max(0, Math.round((msg.timestampMs - last) / 1000)),
  };
}

/**
 * One number for how much a message is for him: "said to him" and "wants a
 * reply" averaged. Each covers the other's blind spot. A plain thanks is said
 * to him and wants nothing; a friend asking a friend wants a reply, but not his.
 */
export function addressScore(s: AddressScores): number {
  return (s.addressed + s.wants_reply) / 2;
}

/** Several models' answers averaged, question by question. */
export function averageScores(all: AddressScores[]): AddressScores {
  const mean = (k: keyof AddressScores) => all.reduce((sum, s) => sum + s[k], 0) / all.length;
  return { addressed: mean("addressed"), wants_reply: mean("wants_reply") };
}

/**
 * What the score alone decides; the streak budget comes after. `answered` is
 * how many of the configured models gave an answer: with one missing, the rest
 * must be surer.
 */
export function shouldWake(scores: AddressScores, answered: number, config: Config): boolean {
  const c = config.group_addressing;
  const bar =
    answered < c.models.length
      ? Math.max(c.wake_threshold, LONE_ANSWER_THRESHOLD)
      : c.wake_threshold;
  return addressScore(scores) >= bar;
}

export type AddressCheckerOptions = {
  config: Config;
  chatDb: ChatDb;
  /** Names the chat's members, for the "opens with someone else's name" fact. */
  contacts?: Contacts;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * Runs the check off the inbound path: the watcher has already moved on when
 * the answer arrives. Every decision is appended to data/state/addressing.jsonl
 * (row id, scores, question version — never the text, which chat.db holds) so
 * thresholds can be recalibrated against what people did next.
 */
export class AddressChecker {
  private wakesToday = new Map<string, number>();
  /** Each chat's checks, one at a time: a wake must count toward the next
   *  message's streak before that message is judged. */
  private chains = new Map<string, Promise<unknown>>();
  /** His wakes soon after he spoke, by chat, from the decision log. */
  private wakes: Map<string, { row: number; rate: number }[]> | null = null;
  private calibration: Calibration | null | undefined;

  constructor(private o: AddressCheckerOptions) {}

  private get cfg() {
    return this.o.config.group_addressing;
  }

  /**
   * Why `msg` should be checked, or null. Only a message the gate turned away
   * for not naming the assistant can be a candidate: one from an unregistered
   * group, from him, or refused for any other reason stays refused whatever
   * the models would say. Uses the plain gate, never shouldAccept, which records
   * guest attempts as a side effect.
   */
  nominate(msg: InboundMessage): CandidateReason | null {
    if (this.cfg.mode === "off") return null;
    const gate = gateInbound(msg, this.o.config);
    if (gate.allow || gate.reason !== "not-mentioned") return null;
    try {
      return candidateReason(msg, this.o.chatDb, this.o.config);
    } catch (err) {
      log.warn("addressing", "could not read chat.db for a candidate", {
        row: msg.rowId,
        err: (err as Error).message,
      });
      return null;
    }
  }

  /**
   * The live watcher's entry: check a candidate in the background and hand a
   * message to wake him to `route`. Null when `msg` isn't a candidate. The
   * promise never rejects, so the inbound path can drop it.
   */
  consider(
    msg: InboundMessage,
    route: (msg: InboundMessage) => void,
  ): Promise<AddressDecision> | null {
    const reason = this.nominate(msg);
    if (!reason) return null;
    return this.check(msg, reason).then((d) => {
      if (d.woken) {
        try {
          route(d.woken);
        } catch (err) {
          log.warn("addressing", "could not hand over a woken message", {
            row: msg.rowId,
            err: (err as Error).message,
          });
        }
      }
      return d;
    });
  }

  /**
   * Boot catch-up's entry: the backlog is read at once and coalesced into one
   * turn per chat, so a woken message joins its chat's batch instead of being
   * routed on its own. Resolves to the marked message, or null.
   */
  async admit(
    msg: InboundMessage,
  ): Promise<(InboundMessage & { unnamedWake: UnnamedWake }) | null> {
    const reason = this.nominate(msg);
    if (!reason) return null;
    return (await this.check(msg, reason)).woken ?? null;
  }

  check(msg: InboundMessage, reason: CandidateReason): Promise<AddressDecision> {
    const prev = this.chains.get(msg.chatGuid) ?? Promise.resolve();
    const run = prev.then(() => this.checkNow(msg, reason));
    const settled = run.catch(() => {});
    this.chains.set(msg.chatGuid, settled);
    void settled.then(() => {
      if (this.chains.get(msg.chatGuid) === settled) this.chains.delete(msg.chatGuid);
    });
    return run;
  }

  /**
   * How far the current un-named streak in this chat has run. Derived from the
   * records each time: chat.db says when he was last addressed on purpose, the
   * decision log says which wakes came after. A restart loses nothing.
   */
  streak(msg: InboundMessage): Streak {
    const since = lastEngagedRow(this.o.chatDb, msg.chatGuid, msg.rowId, this.o.config);
    const wakes = this.loggedWakes(msg.chatGuid).filter((w) => w.row > since && w.row < msg.rowId);
    return { count: wakes.length, expected: wakes.reduce((sum, w) => sum + (1 - w.rate), 0) };
  }

  private rates(): Calibration | null {
    if (this.calibration === undefined) {
      this.calibration = loadCalibration(this.o.config.paths.data_dir, this.cfg.models);
      if (!this.calibration) {
        log.warn(
          "addressing",
          "no measured rates for this wording and these models; using the score itself until calibrated",
          { version: ADDRESS_QUESTIONS_VERSION, models: this.cfg.models.join(",") },
        );
      }
    }
    return this.calibration;
  }

  private loggedWakes(chat: string): { row: number; rate: number }[] {
    if (!this.wakes) {
      this.wakes = new Map();
      const path = join(this.o.config.paths.data_dir, "state", "addressing.jsonl");
      if (existsSync(path)) {
        for (const line of readFileSync(path, "utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const d = JSON.parse(line) as {
              row: number;
              chat: string;
              reason: string;
              mode: string;
              wake: boolean;
              capped?: boolean;
              woke?: boolean;
              rate?: number | null;
              scores?: { wants_reply: number } | null;
            };
            // Records from before `woke` was logged: a wake in "on" mode under the cap.
            const woke = d.woke ?? (d.wake && d.mode === "on" && !d.capped);
            const rate = d.rate ?? d.scores?.wants_reply;
            if (woke && d.reason === "after-assistant" && typeof rate === "number") {
              this.remember(d.chat, d.row, rate);
            }
          } catch {
            // A torn line from a crash mid-append: skip it.
          }
        }
      }
    }
    return this.wakes.get(chat) ?? [];
  }

  private remember(chat: string, row: number, rate: number): void {
    const list = this.wakes?.get(chat) ?? [];
    list.push({ row, rate });
    list.sort((a, b) => a.row - b.row);
    this.wakes?.set(chat, list.slice(-100));
  }

  /**
   * Every configured model's answers, asked at once. One that fails is left
   * out; when none answers this throws.
   */
  private async ask(state: unknown): Promise<{
    byModel: Record<string, AddressScores>;
    attempts: string[];
    error?: string;
  }> {
    const questions = addressQuestions(assistantName(this.o.config));
    const asked = await Promise.allSettled(
      this.cfg.models.map((model) =>
        askJev(state, questions, {
          apiKey: this.o.config.keys.openrouter,
          model,
          fetch: this.o.fetch,
          sleep: this.o.sleep,
          // The slower model holds the message, so a struggling one is given
          // up on in seconds. p95 is 0.35 s for both (2026-12-30).
          tries: 3,
          attemptTimeoutMs: 4000,
          zeroRetention: true,
        }).then((res) => {
          const scores = {
            addressed: Number(res.answers.addressed),
            wants_reply: Number(res.answers.wants_reply),
          };
          if (!Number.isFinite(addressScore(scores))) throw new Error(`${model} gave no number`);
          return { scores, attempts: res.attempts };
        }),
      ),
    );
    const byModel: Record<string, AddressScores> = {};
    const attempts: string[] = [];
    const errors: string[] = [];
    asked.forEach((a, i) => {
      const model = this.cfg.models[i]!;
      if (a.status === "fulfilled") {
        byModel[model] = a.value.scores;
        attempts.push(...a.value.attempts.map((t) => `${model}: ${t}`));
      } else errors.push((a.reason as Error).message);
    });
    if (Object.keys(byModel).length === 0) throw new Error(errors.join("; "));
    return { byModel, attempts, ...(errors.length > 0 ? { error: errors.join("; ") } : {}) };
  }

  private async checkNow(msg: InboundMessage, reason: CandidateReason): Promise<AddressDecision> {
    const now = this.o.now ?? Date.now;
    let decision: AddressDecision;
    let attempts: string[] = [];
    let opensWithOther = false;
    try {
      opensWithOther = opensWithOtherMember(msg, this.o.chatDb, this.o.contacts, this.o.config);
      const state = addressState(msg, this.o.chatDb, this.o.config, {
        opensWithOtherMember: opensWithOther,
      });
      const res = await this.ask(state);
      attempts = res.attempts;
      const answers = Object.values(res.byModel);
      const scores = averageScores(answers);
      decision = {
        reason,
        scores,
        byModel: res.byModel,
        wake: shouldWake(scores, answers.length, this.o.config),
        ...(res.error ? { error: res.error } : {}),
      };
      if (reason === "after-assistant") {
        // Each wake soon after he spoke may be a misfire, and his reply opens
        // the next window. Spend at most `streak_budget` expected wrong wakes
        // between times someone names him or swipe-replies to him.
        decision.rate = measuredRate(addressScore(scores), this.rates());
        decision.streak = this.streak(msg);
        if (
          decision.wake &&
          decision.streak.expected + (1 - decision.rate.value) > this.cfg.streak_budget
        ) {
          decision.wake = false;
          decision.overBudget = true;
        }
      }
    } catch (err) {
      // No answer means no wake: the message is dropped, as it was before this check.
      decision = { reason, wake: false, error: (err as Error).message };
    }

    const day = new Date(now()).toISOString().slice(0, 10);
    const capKey = `${msg.chatGuid}|${day}`;
    let capped = false;
    if (decision.wake && this.cfg.mode === "on") {
      const n = this.wakesToday.get(capKey) ?? 0;
      if (n >= this.cfg.max_wakes_per_group_per_day) capped = true;
      else this.wakesToday.set(capKey, n + 1);
    }

    if (decision.wake && this.cfg.mode === "on" && !capped && decision.scores) {
      decision.woken = {
        ...msg,
        unnamedWake: {
          reason,
          addressed: decision.scores.addressed,
          wantsReply: decision.scores.wants_reply,
          ...(decision.streak ? { streak: decision.streak.count + 1 } : {}),
        },
      };
    }
    this.record(msg, decision, capped, attempts, now(), opensWithOther);
    return decision;
  }

  private record(
    msg: InboundMessage,
    d: AddressDecision,
    capped: boolean,
    attempts: string[],
    at: number,
    opensWithOther: boolean,
  ): void {
    const woke = d.woken !== undefined;
    if (woke && d.reason === "after-assistant" && d.rate) {
      this.loggedWakes(msg.chatGuid);
      this.remember(msg.chatGuid, msg.rowId, d.rate.value);
    }
    const what = !d.scores
      ? "no answer from the models, dropped"
      : d.overBudget
        ? "for the assistant, but the un-named streak is over budget"
        : !d.wake
          ? "not for the assistant"
          : capped
            ? "for the assistant, over today's cap"
            : "for the assistant";
    log.info("addressing", what, {
      mode: this.cfg.mode,
      row: msg.rowId,
      reason: d.reason,
      ...(d.scores ? { score: Number(addressScore(d.scores).toFixed(3)) } : {}),
      addressed: d.scores?.addressed,
      wants_reply: d.scores?.wants_reply,
      ...(d.rate ? { rate: d.rate.value, rate_source: d.rate.source } : {}),
      ...(d.streak
        ? { streak: d.streak.count, expected_wrong: Number(d.streak.expected.toFixed(3)) }
        : {}),
      ...(d.error ? { err: d.error } : {}),
    });
    try {
      const path = join(this.o.config.paths.data_dir, "state", "addressing.jsonl");
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(
        path,
        `${JSON.stringify({
          at: new Date(at).toISOString(),
          row: msg.rowId,
          chat: msg.chatGuid,
          mode: this.cfg.mode,
          version: ADDRESS_QUESTIONS_VERSION,
          models: this.cfg.models,
          reason: d.reason,
          scores: d.scores ?? null,
          byModel: d.byModel ?? null,
          threshold: this.cfg.wake_threshold,
          opensWithOther,
          rate: d.rate?.value ?? null,
          rateSource: d.rate?.source ?? null,
          streak: d.streak ?? null,
          streakBudget: d.streak ? this.cfg.streak_budget : null,
          overBudget: d.overBudget ?? false,
          wake: d.wake,
          capped,
          woke,
          error: d.error ?? null,
          attempts,
        })}\n`,
      );
    } catch (err) {
      log.warn("addressing", "could not append the decision record", {
        err: (err as Error).message,
      });
    }
  }
}

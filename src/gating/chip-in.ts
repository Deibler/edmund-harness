import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config/config.ts";
import type { ChatDb } from "../imessage/db.ts";
import { getRecentMessages } from "../imessage/history.ts";
import type { ChipInKind, InboundMessage } from "../imessage/types.ts";
import { type JevQuestion, askJev } from "../jev/client.ts";
import { log } from "../util/log.ts";
import { addressState, assistantName, reactionTo } from "./address-check.ts";
import { gateInbound, isAssistantMentioned } from "./allowlist.ts";

/**
 * Joining in on a live group conversation that nobody brought him into
 * (`[chip_in]`, docs/chip-in.md). Code decides when it is even worth asking:
 * people going back and forth, a pause, nothing from him lately. Two decision
 * models judge the moment. What he says, and whether, is still his.
 *
 * It is not an answer (address-check.ts) and not outreach on a schedule
 * (brown_nose), and shares no setting, limit or opt-out with either.
 */

/** A conversation is live when this much was said by this many, this recently. */
const LIVE_WINDOW_MS = 10 * 60_000;
const LIVE_MESSAGES = 4;
const LIVE_PEOPLE = 2;
/** He is already part of it if he spoke or was named this recently. */
const APART_MS = 15 * 60_000;

/**
 * Whether this message sits in a live conversation he has no part in: several
 * people going back and forth, nobody naming him, nothing from him.
 */
export function isLiveWithoutHim(msg: InboundMessage, chatDb: ChatDb, config: Config): boolean {
  if (!msg.isGroup || msg.fromMe || !msg.text.trim()) return false;
  if (reactionTo(chatDb, msg.rowId)) return false;
  const lines = getRecentMessages(chatDb, msg.chatGuid, msg.rowId + 1, 40).filter(
    (l) => !l.isTapback && msg.timestampMs - l.timestampMs <= APART_MS,
  );
  const names = config.identity.names;
  if (lines.some((l) => l.fromMe || isAssistantMentioned(l.text, names))) return false;
  const live = lines.filter((l) => msg.timestampMs - l.timestampMs <= LIVE_WINDOW_MS);
  return live.length >= LIVE_MESSAGES && new Set(live.map((l) => l.fromHandle)).size >= LIVE_PEOPLE;
}

/** Whether `[chip_in].groups` takes in this chat. "*" is every group; which
 *  groups he answers in at all is the gate's to say, and `consider` asks it. */
export function chipInCovers(config: Config, chatGuid: string): boolean {
  const { mode, groups } = config.chip_in;
  return mode !== "off" && (groups.includes("*") || groups.includes(chatGuid));
}

const CHIP_IN_KINDS: readonly ChipInKind[] = ["banter", "plans", "asking", "sharing", "private"];

/** Bump with any change to the wording: scores are not comparable across it. */
const CHIP_IN_QUESTIONS_VERSION = "2026-12-30.1";

function chipInQuestions(name: string): Record<string, JevQuestion> {
  return {
    kind: {
      type: "choice",
      instructions: "What is going on in the chat at `latestMessage`?",
      criteria: {
        banter: { what: "Joking around: teasing, bits, one-liners, laughing at something" },
        plans: { what: "Working out when, where or whether to do something together" },
        asking: { what: "Somebody wants to know something and nobody has answered it yet" },
        sharing: { what: "Somebody posted a video, a link, a picture, news or a story" },
        private: {
          what: "Something to stay out of: an argument, bad news, health, money, a breakup, somebody upset, or two people settling something between themselves",
        },
      },
    },
    opening: {
      type: "noul",
      instructions: `${name} is one of the group and has been reading along. Nobody has spoken to him. Would a funny, easygoing friend in his place say something right after \`latestMessage\`?`,
      criteria: {
        true: {
          what: "There is an obvious line to take: a joke to build on, a claim to tease, a take everybody is throwing in on, a question to the whole room that anyone could answer.",
          examples: [
            "(friends ranking fast food) Taco Bell is a top three restaurant and I will not be taking questions",
            "(after a video of a friend falling) the way he just accepted it",
            "does anyone know if that place takes walk-ins",
          ],
        },
        false: {
          what: "It is moving along fine without him: two people sorting out details, a question meant for one person, a thread that is winding down, or nothing to add but agreement.",
          examples: ["ok leaving now", "Sam did you get my text", "yeah same", "k see you at 6"],
        },
      },
    },
    unwelcome: {
      type: "noul",
      instructions: `Would it be awkward if ${name} spoke up right after \`latestMessage\`, when nobody has spoken to him?`,
      criteria: {
        true: "It is personal, tense, sad or serious, or it is between particular people, and a remark from somebody else would feel like butting in.",
        false: "It is an open, casual conversation where anybody in the group might say something.",
      },
    },
  };
}

/** One model's reading of the moment. */
export type ChipInAnswer = { kind: ChipInKind; opening: number; unwelcome: number };

/**
 * How good the moment is: there is an opening, and nobody would mind. `kind`
 * is what the models agree on, or null when they read the room differently.
 */
export function chipInScore(answers: ChipInAnswer[]): { score: number; kind: ChipInKind | null } {
  const mean = (f: (a: ChipInAnswer) => number) =>
    answers.reduce((sum, a) => sum + f(a), 0) / answers.length;
  const kind = answers[0]!.kind;
  return {
    score: (mean((a) => a.opening) + 1 - mean((a) => a.unwelcome)) / 2,
    kind: answers.every((a) => a.kind === kind) ? kind : null,
  };
}

/** Every model's reading, asked at once. One that fails is left out and named in `error`. */
export async function askChipIn(
  state: unknown,
  name: string,
  models: string[],
  apiKey: string,
  via: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ byModel: Record<string, ChipInAnswer>; cost: number; error?: string }> {
  const questions = chipInQuestions(name);
  const byModel: Record<string, ChipInAnswer> = {};
  const errors: string[] = [];
  let cost = 0;
  await Promise.all(
    models.map(async (model) => {
      try {
        const res = await askJev(state, questions, {
          apiKey,
          model,
          ...via,
          // A line that comes late is worse than none.
          tries: 2,
          attemptTimeoutMs: 4000,
          zeroRetention: true,
        });
        cost += res.cost;
        const kind = CHIP_IN_KINDS.find((k) => k === res.answers.kind);
        const opening = Number(res.answers.opening);
        const unwelcome = Number(res.answers.unwelcome);
        if (!kind || !Number.isFinite(opening + unwelcome))
          throw new Error(`${model} gave an answer that cannot be read`);
        byModel[model] = { kind, opening, unwelcome };
      } catch (err) {
        errors.push((err as Error).message);
      }
    }),
  );
  return { byModel, cost, ...(errors.length > 0 ? { error: errors.join("; ") } : {}) };
}

const offPath = (dataDir: string) => join(dataDir, "state", "chip-in-off.json");

/** The groups that told him to stay out, with when. Null when the file cannot
 *  be read: then he stays out of all of them. */
function groupsOff(dataDir: string): Record<string, string> | null {
  const path = offPath(dataDir);
  if (!existsSync(path)) return {};
  try {
    const off = JSON.parse(readFileSync(path, "utf8"));
    return off && typeof off === "object" && !Array.isArray(off) ? off : null;
  } catch {
    return null;
  }
}

export function chipInOff(dataDir: string, chatGuid: string): boolean {
  const off = groupsOff(dataDir);
  return off === null || chatGuid in off;
}

/** A group's own switch. It outranks the config and is read at every moment. */
export function setChipInOff(dataDir: string, chatGuid: string, off: boolean): void {
  const all = groupsOff(dataDir);
  if (all === null) throw new Error(`${offPath(dataDir)} cannot be read; not overwriting it`);
  if (off) all[chatGuid] = new Date().toISOString();
  else delete all[chatGuid];
  mkdirSync(dirname(offPath(dataDir)), { recursive: true });
  writeFileSync(offPath(dataDir), JSON.stringify(all, null, 1));
}

/** How long after he was let in his own line still belongs to it. */
const SPOKE_WITHIN_MS = 5 * 60_000;
/** How long people get to give something back. */
const ANSWERED_WITHIN_MS = 10 * 60_000;
/** Doubling stops here: 32 times the usual gap. */
const MAX_DOUBLINGS = 5;
/** A message this much older than the pause was delivered late. */
const STALE_MS = 60_000;

const SINCE_SQL = `
  SELECT m.ROWID AS row, m.is_from_me AS me, m.date AS date, tgt.is_from_me AS to_him
    FROM message m
    JOIN chat_message_join j ON j.message_id = m.ROWID
    JOIN chat c ON c.ROWID = j.chat_id
    LEFT JOIN message tgt ON tgt.guid = COALESCE(
      m.thread_originator_guid,
      replace(replace(m.associated_message_guid, 'p:0/', ''), 'bp:', ''))
   WHERE c.guid = ? AND m.ROWID > ? AND m.date <= ?
   ORDER BY m.ROWID`;

/**
 * How one of his remarks went over. "silent": he was let in and said nothing.
 * "landed": somebody reacted to it, swiped a reply or said his name. "flat":
 * none of those, which people carrying on around it also is.
 */
export function howItWent(
  chatDb: ChatDb,
  chatGuid: string,
  at: { row: number; ms: number },
  names: string[],
): "silent" | "landed" | "flat" {
  const appleNs = (ms: number) => (ms - 978_307_200_000) * 1_000_000;
  const rows = chatDb
    .query<{ row: number; me: number; date: number; to_him: number | null }>(SINCE_SQL)
    .all(chatGuid, at.row, appleNs(at.ms + SPOKE_WITHIN_MS + ANSWERED_WITHIN_MS));
  const his = rows.find((r) => r.me && r.date <= appleNs(at.ms + SPOKE_WITHIN_MS));
  if (!his) return "silent";
  const after = rows.filter((r) => !r.me && r.row > his.row);
  if (after.some((r) => r.to_him)) return "landed";
  const last = rows.at(-1)!.row;
  const named = getRecentMessages(chatDb, chatGuid, last + 1, 200).some(
    (l) => l.rowId > his.row && !l.fromMe && !l.isTapback && isAssistantMentioned(l.text, names),
  );
  return named ? "landed" : "flat";
}

type Joined = { chat: string; row: number; ms: number };

export type ChipInOutcome =
  | "moved-on"
  | "not-live"
  | "switched-off"
  | "busy"
  | "too-soon"
  | "daily-cap"
  | "no-answer"
  | "private"
  | "below"
  | "join";

export type ChipInOptions = {
  config: Config;
  chatDb: ChatDb;
  /** Whether a turn is already running in this message's conversation. */
  busy: (msg: InboundMessage) => boolean;
  /** Give him the moment. Called in "on" mode only. */
  join: (msg: InboundMessage) => void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export class ChipIn {
  /** One pause being waited out per chat; a newer message starts it again. */
  private waiting = new Map<string, ReturnType<typeof setTimeout>>();
  private past: Joined[] | null = null;

  constructor(private o: ChipInOptions) {}

  private get cfg() {
    return this.o.config.chip_in;
  }

  /** The live watcher's entry, for a message the gate turned away. Boot
   *  catch-up never comes here: that conversation is over. */
  consider(msg: InboundMessage): void {
    if (!chipInCovers(this.o.config, msg.chatGuid)) return;
    const gate = gateInbound(msg, this.o.config);
    if (gate.allow || gate.reason !== "not-mentioned") return;
    clearTimeout(this.waiting.get(msg.chatGuid));
    const timer = setTimeout(() => {
      this.waiting.delete(msg.chatGuid);
      void this.judge(msg).catch((err) =>
        log.warn("chip-in", "could not judge a moment", {
          row: msg.rowId,
          err: (err as Error).message,
        }),
      );
    }, this.cfg.pause_seconds * 1000);
    timer.unref?.();
    this.waiting.set(msg.chatGuid, timer);
  }

  stop(): void {
    for (const t of this.waiting.values()) clearTimeout(t);
    this.waiting.clear();
  }

  /** The moment after `msg`, once the pause has passed. */
  async judge(msg: InboundMessage): Promise<ChipInOutcome> {
    const now = this.o.now ?? Date.now;
    const { config, chatDb } = this.o;
    if (now() - msg.timestampMs > this.cfg.pause_seconds * 1000 + STALE_MS) return "moved-on";
    if (!this.isNewest(msg)) return "moved-on";
    if (!isLiveWithoutHim(msg, chatDb, config)) return "not-live";
    // Everything that needs no model comes before the models are asked, so
    // nothing is sent anywhere for a group that is switched off or was just
    // joined.
    if (chipInOff(config.paths.data_dir, msg.chatGuid)) return this.record(msg, "switched-off");
    if (this.o.busy(msg)) return this.record(msg, "busy");
    const held = this.pace(msg.chatGuid, now());
    if (held) return this.record(msg, held);

    const { byModel, error } = await askChipIn(
      addressState(msg, chatDb, config),
      assistantName(config),
      this.cfg.models,
      config.keys.openrouter,
      { fetch: this.o.fetch, sleep: this.o.sleep },
    );
    const answers = Object.values(byModel);
    // Both or nothing: missing a moment costs nothing, a bad remark does.
    if (answers.length < this.cfg.models.length) {
      return this.record(msg, "no-answer", { byModel, error });
    }
    const { score, kind } = chipInScore(answers);
    const said = { byModel, score, kind };
    if (answers.some((a) => a.kind === "private")) return this.record(msg, "private", said);
    if (score < this.cfg.threshold) return this.record(msg, "below", said);
    if (!this.isNewest(msg)) return this.record(msg, "moved-on", said);
    if (this.o.busy(msg)) return this.record(msg, "busy", said);
    this.joined().push({ chat: msg.chatGuid, row: msg.rowId, ms: now() });
    this.record(msg, "join", said);
    if (this.cfg.mode === "on") this.o.join({ ...msg, chipIn: { kind } });
    return "join";
  }

  private isNewest(msg: InboundMessage): boolean {
    const newest = getRecentMessages(this.o.chatDb, msg.chatGuid, Number.MAX_SAFE_INTEGER, 20)
      .filter((l) => !l.isTapback)
      .at(-1);
    return newest?.rowId === msg.rowId;
  }

  /** Whether it is too soon: the day's share is used, or his last one was
   *  recent. Each remark in a row that got nothing back doubles the wait. */
  private pace(chat: string, nowMs: number): "too-soon" | "daily-cap" | null {
    const past = this.joined().filter((j) => j.chat === chat);
    const last = past.at(-1);
    if (!last) return null;
    const day = past.filter((j) => nowMs - j.ms < 24 * 60 * 60_000);
    if (day.length >= this.cfg.max_per_group_per_day) return "daily-cap";
    let gap = this.cfg.min_minutes_between * 60_000;
    let doublings = 0;
    for (const j of [...past].reverse()) {
      if (doublings >= MAX_DOUBLINGS) break;
      const went = howItWent(this.o.chatDb, chat, j, this.o.config.identity.names);
      if (went === "landed") break;
      if (went === "flat") {
        gap *= 2;
        doublings++;
      }
    }
    return nowMs - last.ms < gap ? "too-soon" : null;
  }

  /** Every time he was let in, oldest first, from the log: a restart must not
   *  forget the last one. A shadow run counts its own and no others. */
  private joined(): Joined[] {
    if (this.past) return this.past;
    this.past = [];
    const path = this.logPath();
    if (!existsSync(path)) return this.past;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const d = JSON.parse(line) as { at: string; chat: string; row: number } & {
          outcome: ChipInOutcome;
          mode: string;
        };
        if (d.outcome === "join" && d.mode === this.cfg.mode)
          this.past.push({ chat: d.chat, row: d.row, ms: Date.parse(d.at) });
      } catch {
        // A torn line from a crash mid-append: skip it.
      }
    }
    return this.past;
  }

  private logPath(): string {
    return join(this.o.config.paths.data_dir, "state", "chip-in.jsonl");
  }

  private record(
    msg: InboundMessage,
    outcome: ChipInOutcome,
    said: {
      byModel?: Record<string, ChipInAnswer>;
      score?: number;
      kind?: ChipInKind | null;
      error?: string;
    } = {},
  ): ChipInOutcome {
    log.info("chip-in", outcome, {
      mode: this.cfg.mode,
      row: msg.rowId,
      ...(said.score === undefined ? {} : { score: Number(said.score.toFixed(3)) }),
      ...(said.kind ? { kind: said.kind } : {}),
      ...(said.error ? { err: said.error } : {}),
    });
    try {
      mkdirSync(dirname(this.logPath()), { recursive: true });
      appendFileSync(
        this.logPath(),
        `${JSON.stringify({
          at: new Date((this.o.now ?? Date.now)()).toISOString(),
          row: msg.rowId,
          chat: msg.chatGuid,
          mode: this.cfg.mode,
          version: CHIP_IN_QUESTIONS_VERSION,
          threshold: this.cfg.threshold,
          outcome,
          score: said.score ?? null,
          kind: said.kind ?? null,
          byModel: said.byModel ?? null,
          error: said.error ?? null,
        })}\n`,
      );
    } catch (err) {
      log.warn("chip-in", "could not append the record", { err: (err as Error).message });
    }
    return outcome;
  }
}

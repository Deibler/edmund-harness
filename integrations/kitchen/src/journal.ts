/**
 * The household journal: what was proposed, said and decided, one line each.
 *
 * The ledger (`events.jsonl`) records what happened to food. This records the
 * conversation around it: the dinner that was suggested for a night, what a
 * person said back, what they ate instead, and the standing things they have
 * told the kitchen. Until 2026-12-15 those lived in places nothing read back:
 * a person's "no, we have had so much chicken" was the free-text reason on a
 * dropped plan (151 of 212 plans were dropped, and no code read the reason),
 * and a preference was a bare value in the registry with no record of who
 * asked for it or when.
 *
 * Append-only, like the ledger, and for the same reason: an entry is never
 * edited, a later one replaces it, and everything read from here is a fold.
 * Two people talk to one kitchen from two threads, and this file is the only
 * memory both threads share.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accountDir } from "./accounts.ts";
import { nowIso } from "./store.ts";

/**
 * A dish as a journal entry names it: the recipe page when there is one, and
 * what kind of dinner it is, so a run of the same kind can be counted
 * (`variety.ts`) and a goal can be checked against what was offered.
 */
export type DishRef = {
  recipe?: string | null;
  name: string;
  /** Main protein, one of `PROTEINS`. */
  protein?: string | null;
  /** What it is on the plate, one of `FORMATS`. */
  format?: string | null;
  /** The cuisine or flavour family, in a word or two: "cajun", "japanese". */
  style?: string | null;
  /** Whoever chose it estimated these, per serving. */
  protein_g?: number | null;
  kcal?: number | null;
};

type Base = { id: string; ts: string };

/** A dinner put forward for one night. A later one for the same night replaces it. */
export type Proposed = Base & {
  kind: "proposed";
  /** The local calendar day the dinner is for, YYYY-MM-DD. */
  night: string;
  dish: DishRef;
  /** Who chose it: "edmund", "formula" (the fallback pick), or a member's principal. */
  by: string;
  /** One line on why this dish, tonight. */
  why?: string | null;
  /** Other dinners offered beside it, each a different kind. */
  also?: DishRef[];
  /** Minutes from the first thing the cook does to the table, thawing and slow cooking included. */
  lead?: number | null;
  /** The message to send the household. Absent when they already know. */
  text?: string | null;
  /** When that message goes out. Null means it never does. */
  sendAt?: string | null;
  /** Somebody said yes to it, or asked for it. */
  agreed?: boolean;
  /** The ledger plan opened for it, once agreed. */
  plan?: string | null;
  /** The chat it was recorded from. */
  session?: string | null;
};

/** The message for a proposal went out. */
export type Sent = Base & { kind: "sent"; night: string; proposal: string; to: string[] };

/** What a person said back about a night's dinner, in their words. */
export type Answer = Base & {
  kind: "answer";
  night: string;
  who?: string | null;
  said: string;
  verdict: "yes" | "no" | "change";
  /** The proposal it answers, when known. */
  proposal?: string | null;
};

/** How the night ended, when anybody said. */
export type Outcome = Base & {
  kind: "outcome";
  night: string;
  /**
   * "cooked" the proposed dish, "other" something else at home, "out" a
   * restaurant or takeout, "leftovers", or "none" for no dinner to plan.
   */
  what: "cooked" | "other" | "out" | "leftovers" | "none";
  dish?: DishRef | null;
  who?: string | null;
  said?: string | null;
};

/**
 * The topics a statement can be filed under. The first four set something in
 * the registry. A goal is what they are aiming for with food at the moment
 * ("more protein, we have started lifting"): it lapses unless renewed, so the
 * kitchen asks again and does not cook to a goal from four months ago.
 */
export const TOPICS = ["eat_time", "avoid_food", "avoid_method", "style", "goal", "note"] as const;
export type Topic = (typeof TOPICS)[number];

/** A standing thing a member told the kitchen. */
export type Said = Base & {
  kind: "said";
  topic: Topic;
  /** Their words, or as near as the chat allows. */
  text: string;
  /** The setting it names: "18:45", "crockpot", "mushrooms". */
  value?: string | null;
  /** For an avoid topic: they said this is fine again. */
  lift?: boolean;
  who?: string | null;
  /** True for now, not for good: the day to stop relying on it, YYYY-MM-DD. */
  until?: string | null;
  session?: string | null;
};

/** A statement taken back. */
type Withdrawn = Base & {
  kind: "withdrawn";
  target: string;
  who?: string | null;
  why?: string | null;
};

/** An open question was put to somebody, so the other thread does not ask it again. */
export type Asked = Base & {
  kind: "asked";
  /** The question's key, as `openQuestions` names it. */
  question: string;
  who?: string | null;
  session?: string | null;
};

export type JournalEntry = Proposed | Sent | Answer | Outcome | Said | Withdrawn | Asked;

/** Everything of an entry the caller supplies; `id` and `ts` are stamped here. */
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type NewEntry = DistributiveOmit<JournalEntry, "id" | "ts"> & { id?: string; ts?: string };

export function journalPath(account: string): string {
  return join(accountDir(), account, "journal.jsonl");
}

function shortId(): string {
  return Array.from({ length: 8 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join(
    "",
  );
}

/**
 * Every entry, oldest first. A line that does not parse is skipped: writers
 * append without a lock, and one torn line must not cost the household its
 * history.
 */
export function readJournal(account: string): JournalEntry[] {
  const path = journalPath(account);
  if (!existsSync(path)) return [];
  const out: JournalEntry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t) as JournalEntry;
      if (e && typeof e === "object" && typeof e.kind === "string" && typeof e.id === "string") {
        out.push(e);
      }
    } catch {
      /* torn line */
    }
  }
  return out;
}

/** A moment as the journal writes one. */
export const stampOf = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

/** Append entries and return them as written. */
export function journal(account: string, entries: NewEntry[], now?: string): JournalEntry[] {
  if (!entries.length) return [];
  const ts = now ?? nowIso();
  const written = entries.map((e) => ({ ...e, id: e.id ?? shortId(), ts: e.ts ?? ts }));
  const path = journalPath(account);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${written.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return written as JournalEntry[];
}

/** The local calendar day of a moment, YYYY-MM-DD. Never the UTC day. */
export function nightOf(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Whether a string is a calendar day this file would write. */
export function isNight(s: unknown): s is string {
  return (
    typeof s === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    !Number.isNaN(Date.parse(`${s}T12:00:00`))
  );
}

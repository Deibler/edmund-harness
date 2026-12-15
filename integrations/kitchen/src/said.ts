/**
 * What the household has told the kitchen, and what it still has to ask.
 *
 * A preference used to be a bare value in the registry. On 2026-12-15 this
 * household's read `avoid_methods: [instantpot, airfryer, crockpot]` and
 * nothing recorded who asked for any of the three, when, or why, so nothing
 * could ever revisit it: the slow cooker went on that list after a month of
 * six-hour dinners texted at three o'clock, which was the text's fault.
 *
 * A statement is one journal line: a person's words, who, when, and the
 * setting it names. The registry keeps the value every other module reads,
 * and is written here and nowhere else for these topics, so the two cannot
 * disagree about anything said from now on. A value already in the registry
 * with nobody on record behind it is reported as exactly that.
 *
 * The questions are derived, never stored: a question is open because the
 * answer is missing, and closes when the answer arrives. Nothing has to be
 * kept current for the list to be right.
 */

import { getAccount, updateAccount } from "./accounts.ts";
import {
  type Asked,
  type JournalEntry,
  type Said,
  type Topic,
  journal,
  nightOf,
  readJournal,
} from "./journal.ts";
import { METHOD_LABEL, type Method, menu, methodOf } from "./recipes.ts";
import type { Account } from "./types.ts";

/**
 * How long a goal is relied on before the kitchen asks whether it still
 * holds, when whoever stated it gave no end. The standing steer on this
 * household's dinner text said one of them "is cutting" for four months
 * without anybody being asked.
 */
export const GOAL_REVIEW_DAYS = 42;

/** "6:45 pm", "645pm", "18:45", "7" -> "18:45". Null when it is not a time of day. */
export function parseClock(raw: string): string | null {
  const s = raw.trim().toLowerCase().replace(/\./g, "");
  const m = /^(\d{1,2})(?::?(\d{2}))?\s*(am|pm)?$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? "0");
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    if (m[3] === "pm" && h < 12) h += 12;
    if (m[3] === "am" && h === 12) h = 0;
  } else if (!m[2] && h >= 1 && h <= 11) {
    // A bare "7" about dinner is the evening.
    h += 12;
  }
  if (h > 23) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/** The method a person's word for it names ("slow cooker", "crock pot", "crockpot"). */
export function parseMethod(raw: string): Method | null {
  const flat = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
  const want = flat(raw);
  if (!want) return null;
  for (const [id, label] of Object.entries(METHOD_LABEL)) {
    if (flat(id) === want || flat(label) === want) return id as Method;
  }
  const also: Record<string, Method> = {
    slowcooker: "crockpot",
    crock: "crockpot",
    pressurecooker: "instantpot",
    instapot: "instantpot",
  };
  return also[want] ?? null;
}

const methodName = (m: string) => (METHOD_LABEL[m as Method] ?? m).toLowerCase();

/** The statements that still stand, oldest first. */
export function statements(
  account: string,
  opts: { now?: Date; entries?: JournalEntry[] } = {},
): Said[] {
  const entries = opts.entries ?? readJournal(account);
  const today = nightOf(opts.now ?? new Date());
  const gone = new Set(entries.flatMap((e) => (e.kind === "withdrawn" ? [e.target] : [])));
  const said = entries.filter(
    (e): e is Said => e.kind === "said" && !gone.has(e.id) && !(e.until && e.until < today),
  );
  // One eat time and one style at a time; an avoid topic keeps the newest word on each value.
  const key = (s: Said) =>
    s.topic === "note"
      ? s.id
      : s.topic === "eat_time" || s.topic === "style"
        ? s.topic
        : `${s.topic}:${(s.value ?? "").toLowerCase()}`;
  const newest = new Map<string, Said>();
  for (const s of said) newest.set(key(s), s);
  const keep = new Set([...newest.values()].map((s) => s.id));
  return said.filter((s) => keep.has(s.id));
}

export type SayInput = {
  topic: Topic;
  text: string;
  value?: string | null;
  lift?: boolean;
  who?: string | null;
  until?: string | null;
  session?: string | null;
};

const without = (list: string[] | undefined, v: string) =>
  (list ?? []).filter((x) => x.toLowerCase() !== v.toLowerCase());
const withValue = (list: string[] | undefined, v: string) => [...without(list, v), v];

/** The registry change a statement makes, or null for one that sets nothing. */
function settingFor(
  acct: Account,
  topic: Topic,
  value: string | null,
  lift: boolean,
): { patch: Partial<Account>; did: string } | null {
  if (topic === "eat_time" && value) {
    return {
      patch: { schedule: { dinner: lift ? null : value } },
      did: lift ? "cleared the eat time" : `dinner is on the table at ${value}`,
    };
  }
  if (topic === "style") {
    return {
      patch: { diet: { style: lift ? null : value } },
      did: lift ? "cleared how they eat" : `how they eat: ${value}`,
    };
  }
  if (topic === "avoid_food" && value) {
    const avoid = lift ? without(acct.diet?.avoid, value) : withValue(acct.diet?.avoid, value);
    return {
      patch: { diet: { avoid } },
      did: lift ? `${value} is off the never-use list` : `${value} is on the never-use list`,
    };
  }
  if (topic === "avoid_method" && value) {
    const avoid_methods = lift
      ? without(acct.prefs?.avoid_methods, value)
      : withValue(acct.prefs?.avoid_methods, value);
    return {
      // `prefs` is replaced whole by `updateAccount`, so carry the rest of it.
      patch: { prefs: { ...(acct.prefs ?? {}), avoid_methods } },
      did: lift
        ? `${methodName(value)} dinners can be suggested again`
        : `${methodName(value)} dinners are not suggested`,
    };
  }
  return null;
}

/**
 * Record what a person said, and set what it names. Throws on a value the
 * topic cannot take, with what it can.
 */
export function say(account: string, input: SayInput, now?: string): { entry: Said; did: string } {
  const acct = getAccount(account);
  if (!acct) throw new Error(`No household "${account}".`);
  const text = input.text.trim();
  if (!text) throw new Error("Say what they said: text is their words.");
  let value = input.value?.trim() || null;

  if (input.topic === "eat_time") {
    const at = parseClock(value ?? text);
    if (!at) throw new Error(`"${value ?? text}" is not a time of day. Give value like "18:45".`);
    value = at;
  } else if (input.topic === "avoid_method") {
    const m = parseMethod(value ?? "");
    if (!m) {
      throw new Error(
        `"${value ?? ""}" is not a cooking method the kitchen knows. One of: ${Object.values(METHOD_LABEL).join(", ")}.`,
      );
    }
    value = m;
  } else if ((input.topic === "avoid_food" || input.topic === "style") && !value) {
    throw new Error(`A ${input.topic} statement needs value: the food, or how they eat.`);
  }
  if (input.until && !/^\d{4}-\d{2}-\d{2}$/.test(input.until)) {
    throw new Error(`until is a date, YYYY-MM-DD, not "${input.until}".`);
  }
  // A goal with no end given is checked again in six weeks.
  const until =
    input.until ??
    (input.topic === "goal"
      ? nightOf(
          new Date(Date.parse(now ?? new Date().toISOString()) + GOAL_REVIEW_DAYS * 86_400_000),
        )
      : null);

  const set = settingFor(acct, input.topic, value, !!input.lift);
  const [entry] = journal(
    account,
    [
      {
        kind: "said",
        topic: input.topic,
        text,
        value,
        ...(input.lift ? { lift: true } : {}),
        who: input.who ?? null,
        until,
        session: input.session ?? null,
      },
    ],
    now,
  );
  if (set) updateAccount(account, set.patch);
  return { entry: entry as Said, did: set?.did ?? "noted" };
}

/**
 * Take a statement back, and with it the setting it made. A setting somebody
 * else has since restated is left alone.
 */
export function withdraw(
  account: string,
  id: string,
  by: { who?: string | null; why?: string | null } = {},
  now?: string,
): { entry: Said; did: string } {
  const acct = getAccount(account);
  if (!acct) throw new Error(`No household "${account}".`);
  const standing = statements(account);
  const target = standing.find((s) => s.id === id);
  if (!target) {
    throw new Error(
      `No standing statement "${id}". Standing: ${standing.map((s) => s.id).join(", ") || "none"}.`,
    );
  }
  journal(
    account,
    [{ kind: "withdrawn", target: id, who: by.who ?? null, why: by.why ?? null }],
    now,
  );
  // Undo what it set: taking back "no slow cooker" allows it, taking back a lift bans it again.
  const undo = settingFor(acct, target.topic, target.value ?? null, !target.lift);
  if (undo) updateAccount(account, undo.patch);
  return { entry: target, did: undo?.did ?? "withdrawn" };
}

/* ── what is still to ask ────────────────────────────────────────────────── */

export type Question = {
  /** Stable name for the question, used to mark it asked. */
  key: string;
  question: string;
  /** What not knowing costs, in one sentence. */
  why: string;
  /** How to record the answer. */
  record: string;
  /** How much not knowing costs, for the order they are shown in. */
  weight: number;
  /** Each time it was put to somebody, oldest first. */
  asked: Asked[];
};

/** How long a question that got no answer is left alone before it is put again. */
export const ASK_AGAIN_DAYS = 7;

/**
 * The day an unanswered question can be put again, or null when it can be
 * put now. Without it an open question rode on dinner text after dinner text
 * until somebody answered: rehearsed over eight mornings with nobody
 * answering, the eat time was asked on three days out of six.
 */
export function restsUntil(q: Pick<Question, "asked">, now = new Date()): string | null {
  const last = q.asked.at(-1);
  if (!last) return null;
  const again = new Date(Date.parse(last.ts) + ASK_AGAIN_DAYS * 86_400_000);
  return again.getTime() > now.getTime() ? nightOf(again) : null;
}

/**
 * What the kitchen needs to know and nobody has said.
 *
 * Two kinds today. The eat time, when the household gets a dinner text: the
 * text is timed back from it. And every cooking method on the never-suggest
 * list that no statement stands behind: it hides a whole class of dinners on
 * nobody's recorded say-so.
 */
export function openQuestions(
  account: string,
  acct: Account,
  opts: { entries?: JournalEntry[]; now?: Date } = {},
): Question[] {
  const entries = opts.entries ?? readJournal(account);
  const standing = statements(account, { entries, ...(opts.now ? { now: opts.now } : {}) });
  const askedOf = (key: string) =>
    entries.filter((e): e is Asked => e.kind === "asked" && e.question === key);
  const out: Question[] = [];

  const texts = (acct.dinners ?? []).filter((d) => d.on && d.meal === "dinner");
  const texted = texts.length > 0;
  if (texted && !acct.schedule?.dinner) {
    const usual = texts[0]?.at ?? null;
    out.push({
      key: "eat_time",
      question: "What time do they want dinner on the table on a weeknight?",
      why: `The dinner text is timed back from it. Until it is known, every text goes at ${usual ?? "the one usual time"} whatever the dish needs, so a dinner that takes hours arrives too late to start.`,
      record: `kitchen_household action:"say" topic:"eat_time" value:"18:45" text:<their words>`,
      // Before any other: every text's timing hangs on it.
      weight: Number.MAX_SAFE_INTEGER,
      asked: askedOf("eat_time"),
    });
  }

  if (!standing.some((s) => s.topic === "goal")) {
    const last = entries.filter((e): e is Said => e.kind === "said" && e.topic === "goal").at(-1);
    const steered = texts.find((d) => d.note) ?? null;
    const steer = steered?.note ?? null;
    const was = last
      ? ` The last one on record was "${last.text}" (${last.ts.slice(0, 10)}), which was due a check.`
      : steer
        ? ` The dinner text has carried this steer since ${steered?.created.slice(0, 10)}: "${steer}". Ask whether it still holds.`
        : "";
    out.push({
      key: "goal",
      question: "What are they aiming for with dinners at the moment?",
      why: `Dinners are chosen to fit it (more protein while they are training, lighter, cheaper, quicker), and nothing current is on record.${was}`,
      record: `kitchen_household action:"say" topic:"goal" text:<their words>`,
      // Second only to the eat time: it shapes every dinner chosen.
      weight: Number.MAX_SAFE_INTEGER - 1,
      asked: askedOf("goal"),
    });
  }

  const spoken = new Set(
    standing.filter((s) => s.topic === "avoid_method").map((s) => (s.value ?? "").toLowerCase()),
  );
  const dinners = menu(account).filter((r) => r.cat === "dinner");
  for (const m of acct.prefs?.avoid_methods ?? []) {
    if (spoken.has(m.toLowerCase())) continue;
    const hidden = dinners.filter((r) => methodOf(r) === m).length;
    // A ban that hides nothing costs nothing, and a question about it is noise.
    if (!hidden) continue;
    const key = `avoid_method:${m}`;
    out.push({
      key,
      question: `Do they still want ${methodName(m)} dinners left out?`,
      why: `It is on the never-suggest list and nobody is on record as asking for that. It hides ${hidden} dinner${hidden === 1 ? "" : "s"} they have recipes for.`,
      record: `kitchen_household action:"say" topic:"avoid_method" value:"${methodName(m)}" text:<their words>, with lift:true if it is fine again`,
      weight: hidden,
      asked: askedOf(key),
    });
  }
  return out.sort((a, b) => b.weight - a.weight);
}

/** Mark a question as put to somebody, so another thread does not repeat it the same day. */
export function markAsked(
  account: string,
  key: string,
  by: { who?: string | null; session?: string | null } = {},
  now?: string,
): Asked {
  const [e] = journal(
    account,
    [{ kind: "asked", question: key, who: by.who ?? null, session: by.session ?? null }],
    now,
  );
  return e as Asked;
}

/**
 * The skill curator — a background pass that looks across every conversation
 * at once and asks whether the same job keeps arriving in different rooms.
 *
 * The existing `create_skill` path is per-conversation and reactive: the model
 * notices, mid-turn, that it has done this before *for this person*. In four
 * months of operation it produced exactly one skill. It cannot see the thing
 * this pass exists for — that six different people asked for the same shaped
 * thing, none of them twice, so no single conversation ever felt repetitive.
 *
 * What it mines
 * -------------
 * `recall.sqlite`, not chat.db. The recall index is already keyed by chat and
 * sender, already maintained, and already excludes what the harness could not
 * read. Nothing here has to be kept current by hand — the moment it needs
 * feeding it will stop being fed. Human messages only (`sender != 'me'`):
 * Edmund's own replies describe how he answered, and training the catalogue on
 * his own output would let one bad habit become a documented procedure.
 *
 * The bar
 * -------
 * Most runs must produce nothing, and the caps here are what make that true
 * rather than hoped for:
 *
 *   • a pattern needs >= MIN_OCCURRENCES sightings across >= MIN_CHATS
 *     distinct conversations. Two asks from one person is that person's
 *     private habit, and `create_skill` already covers it.
 *   • at most one new skill per run.
 *   • a hard ceiling on how many curated skills may exist at all. The
 *     catalogue is read by the model to decide what it can do; a hundred
 *     mediocre entries is worse than five good ones.
 *   • per-chat sampling cap. One conversation supplies 29% of all messages
 *     in this deployment, and without a cap every "cross-conversation
 *     pattern" would be that one person's workflow wearing a disguise.
 *
 * What it may write
 * -----------------
 * Instructions only. No scripts, no extra files. These skills are written by
 * a model, from other people's conversations, without anyone reviewing them
 * first, and they become globally readable. That combination earns the
 * narrowest possible blast radius: text a future turn reads, and nothing that
 * executes. The leak scan (privacy.ts) then refuses anything still carrying a
 * name, number or address out of the chats it was distilled from.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Config } from "../config/config.ts";
import type { ChatDb } from "../imessage/db.ts";
import { getGroupParticipants } from "../imessage/participants.ts";
import { runModelOneShot } from "../model/one-shot.ts";
import { PERSONA_DIR } from "../model/persona.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import { recordSpend } from "../spend/ledger.ts";
import { log } from "../util/log.ts";
import { authorSkill } from "./author.ts";
import { type InstallRecord, categoryOf, isValidSkillName, readDb, writeDb } from "./installer.ts";
import { curatedSkillsRoot } from "./paths.ts";
import { describeLeaks, findLeaks } from "./privacy.ts";

const CURATOR_TIMEOUT_MS = 180_000;

/** Evidence thresholds. A "pattern" that clears them all is not a coincidence.
 *  Chats and people are both required. Chats alone let one person who asked
 *  in five chats (their DM and four groups) pass as five; that is how one
 *  family's explainer-video project became a global skill on 2026-10-16
 *  (7 refs, 5 chats, 1 sender). People alone let two members of one family
 *  group pass as two unrelated rooms. */
export const MIN_OCCURRENCES = 3;
export const MIN_CHATS = 2;
export const MIN_PEOPLE = 2;

/** One ask reduced to who asked and where. */
export type Asker = { person: string; chat: string };

/**
 * Whether the evidence includes two people who, as far as Edmund can see, do
 * not share a room: neither asked in a chat the other is in. "In" a chat
 * means asked there, or is a member of it in chat.db (`membersOf`), so a
 * silent member of the family group counts as present.
 *
 * Counting people and chats separately let one family through: a family
 * group with two members asking, plus one member's own DM, is two people in
 * two chats. This is the prompt's "people who do not know each other" in the
 * strongest form the data supports while the bar stays reachable. Stricter,
 * "no group in common at all", failed 6 of the 12 live curated skills on
 * 2026-10-23: one person behind them is in 65 groups, so nearly everyone
 * shares some group with them. This rule fails 2 (the 10-16 family skill,
 * and one whose two people asked in a room both are in). What it cannot
 * see: two people who share a group but each asked somewhere the other is
 * not, and people who know each other outside Edmund's chats.
 */
export function hasUnrelatedPair(
  asks: Asker[],
  membersOf: (chat: string) => string[] = () => [],
): boolean {
  const asked = new Map<string, Set<string>>();
  for (const a of asks) {
    const chats = asked.get(a.person) ?? new Set<string>();
    chats.add(a.chat);
    asked.set(a.person, chats);
  }
  const present = new Map<string, Set<string>>();
  const presentIn = (chat: string) => {
    let s = present.get(chat);
    if (!s) {
      s = new Set(membersOf(chat));
      for (const a of asks) if (a.chat === chat) s.add(a.person);
      present.set(chat, s);
    }
    return s;
  };
  const people = [...asked.keys()];
  const meets = (p: string, q: string) => [...asked.get(p)!].some((c) => presentIn(c).has(q));
  for (let i = 0; i < people.length; i++) {
    for (let j = i + 1; j < people.length; j++) {
      if (!meets(people[i]!, people[j]!) && !meets(people[j]!, people[i]!)) return true;
    }
  }
  return false;
}

/**
 * The people in a chat according to chat.db, as person keys. Without a
 * chat.db only the askers themselves are known to be present.
 */
export function chatMembers(
  chatDb: ChatDb | undefined,
  contacts: Pick<ContactBook, "canon" | "displayName">,
): (chat: string) => string[] {
  const cache = new Map<string, string[]>();
  return (chat) => {
    if (!chatDb) return [];
    let members = cache.get(chat);
    if (!members) {
      try {
        members = getGroupParticipants(chatDb, chat).map((h) => personKey(contacts, h));
      } catch {
        members = [];
      }
      cache.set(chat, members);
    }
    return members;
  };
}

/**
 * Who sent a message, as one key per person. `canon` merges only the handles
 * listed together in `[[contacts]]`; the name the operator's books give a
 * handle also joins a phone number and an Apple ID on the same contact card.
 * Two different people with the same saved name merge too, which can only
 * make the bar harder to clear. A person with no saved name who writes from
 * two handles still counts twice; the two-chat requirement is the backstop.
 */
export function personKey(
  contacts: Pick<ContactBook, "canon" | "displayName">,
  handle: string,
): string {
  const name = contacts.displayName(handle)?.trim().toLowerCase();
  return name ? `name:${name}` : contacts.canon(handle);
}

/** Sampling. Bounded so one run cannot cost an unbounded amount of context. */
const MAX_SAMPLE_MESSAGES = 400;
const MAX_PER_CHAT = 40;
const MIN_MESSAGE_CHARS = 25;
const MAX_MESSAGE_CHARS = 400;

export type CuratorDeps = {
  config: Config;
  dataDir: string;
  skillsRoot: string;
  dbPath: string;
  contacts: ContactBook;
  /** Group membership for the evidence bar (hasUnrelatedPair). Without it
   *  only who asked where is known, and a silent member of a shared group
   *  is not seen. */
  chatDb?: ChatDb;
  /** Injectable so tests never spawn a model. */
  runModel?: typeof runModelOneShot;
  /** Injectable clock, for testing the interval gate. */
  now?: () => number;
};

export type CuratorOutcome =
  | { ran: false; reason: string; atCeiling?: true }
  | { ran: true; created: string | null; considered: number; rejected: string[] };

/**
 * A chat as the curator prompt and a skill's provenance name it: stable and
 * opaque. It was the guid's first 12 characters, which for a DM
 * (`any;-;+1555…`) is the country and area code and a digit of the number.
 */
export function chatTag(chatGuid: string): string {
  return `c${createHash("sha256").update(chatGuid).digest("hex").slice(0, 6)}`;
}

/**
 * One human message, flattened for the prompt. `sender` is for vetting
 *  only and never reaches the prompt.
 */
export type SampledAsk = { ref: string; chat: string; sender: string; text: string; ts: number };

/**
 * Pull a diverse sample of what people actually asked for.
 *
 * Round-robins across chats instead of taking the newest N overall, so a
 * single busy conversation cannot crowd every other room out of the sample.
 * That is the difference between "a pattern across conversations" and
 * "whatever the loudest chat did this week".
 */
export function sampleRecentAsks(
  recallDbPath: string,
  opts: { sinceMs: number; now?: number; personOf?: (handle: string) => string },
): SampledAsk[] {
  const personOf = opts.personOf ?? ((h: string) => h);
  const db = new Database(recallDbPath, { readonly: true });
  try {
    const rows = db
      .query<
        { ref: string; chat_guid: string | null; sender: string; text: string; ts: number },
        [number]
      >(
        `SELECT ref, chat_guid, sender, text, ts
           FROM rows
          WHERE kind = 'message'
            AND sender IS NOT NULL AND sender != 'me'
            AND ts >= ?
          ORDER BY ts DESC`,
      )
      .all(opts.sinceMs);

    // Bucketed by person, not by chat: the cap exists so one loud voice
    // cannot be the pattern, and one person in five chats is still one voice.
    const byPerson = new Map<string, SampledAsk[]>();
    for (const r of rows) {
      const text = stripIndexPrefix(r.text);
      if (text.length < MIN_MESSAGE_CHARS) continue;
      const chat = r.chat_guid ?? "(unknown)";
      const sender = personOf(r.sender);
      const bucket = byPerson.get(sender) ?? [];
      if (bucket.length >= MAX_PER_CHAT) continue;
      bucket.push({ ref: r.ref, chat, sender, text: text.slice(0, MAX_MESSAGE_CHARS), ts: r.ts });
      byPerson.set(sender, bucket);
    }

    // Round-robin so the sample is wide before it is deep.
    const out: SampledAsk[] = [];
    const buckets = [...byPerson.values()];
    for (let i = 0; out.length < MAX_SAMPLE_MESSAGES; i++) {
      let progressed = false;
      for (const b of buckets) {
        const item = b[i];
        if (!item) continue;
        out.push(item);
        progressed = true;
        if (out.length >= MAX_SAMPLE_MESSAGES) break;
      }
      if (!progressed) break;
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * The indexer stores a display-prefixed line ("[2026-08-29] +1555…: text").
 * The prefix is the sender's handle, which is exactly the personal detail the
 * curator must never see — strip it before the text reaches the prompt rather
 * than relying on the leak scan to catch it on the way out.
 */
function stripIndexPrefix(text: string): string {
  return text.replace(/^\[\d{4}-\d{2}-\d{2}\]\s*[^:]{0,64}:\s*/, "").trim();
}

const CURATOR_PROMPT = `You are the skill curator for a personal assistant that talks to many
different people in separate conversations.

You are shown a sample of things people ASKED FOR, drawn from many different
chats. Chats are identified by an opaque id only. Your job is to find a
recurring JOB — the same shaped request arriving from unrelated people — and
write a skill that makes the assistant better at that job next time.

WHAT COUNTS AS A PATTERN
  • The same underlying task, asked by people who do not know each other.
  • At least ${MIN_OCCURRENCES} separate occurrences, from at least ${MIN_PEOPLE} different people
    in at least ${MIN_CHATS} different chats. The same person asking in several
    chats (their DM and a group) is one person, and two people in one group
    chat are one room. Every sample line carries an opaque person id.
  • The repetition must be in the TASK, not the topic. Four people mentioning
    the weather is not a pattern. Four people asking "should I leave now given
    the radar" is a pattern: it has a procedure.

WHAT DOES NOT COUNT
  • One person asking repeatedly. That is their habit, and a per-chat skill
    already handles it.
  • Anything an existing skill already covers (the catalogue is below).
  • A topic with no procedure. If you cannot write down steps that would make
    the next answer better, there is no skill here — only a subject.
  • Anything that needs someone's personal details to be useful.

REPORTING NOTHING IS THE NORMAL OUTCOME.
Most weeks contain no new pattern. An unnecessary skill is worse than a
missing one: it is read, believed, and followed. If nothing clears the bar,
return {"skills": []} and say why in "notes". Do not stretch to fill the slot.

THE SKILL YOU WRITE
Write it for a stranger who will follow it cold, with no memory of the
conversations it came from. It must contain NO names, phone numbers, email
addresses, street addresses, or details identifying anyone. Write the
procedure, not the anecdote. Instructions only — no scripts, no extra files.

OUTPUT — raw JSON, no prose, no code fence:
{
  "skills": [
    {
      "name": "kebab-case-name",
      "description": "one line: what it does and when to reach for it",
      "instructions": "the full SKILL.md body — the steps, the tools, the format, the gotchas",
      "evidence": [
        {"ref": "msg:...", "chat": "chat id", "reading": "what this ask was really after"}
      ],
      "why_now": "why this is a durable job and not a coincidence"
    }
  ],
  "notes": "one line on what you considered and rejected"
}

Return at most ONE skill. Cite real refs from the sample — an entry whose
evidence does not come from ${MIN_PEOPLE} distinct people in ${MIN_CHATS} distinct chats
will be discarded.`;

type ProposedSkill = {
  name?: unknown;
  description?: unknown;
  instructions?: unknown;
  evidence?: unknown;
  why_now?: unknown;
};

export type Proposal = {
  name: string;
  description: string;
  instructions: string;
  evidence: { ref: string; chat: string; reading: string }[];
  whyNow: string;
};

/** Parse the model's JSON, tolerating a fenced block. Returns [] on garbage. */
export function parseProposals(raw: string | null): { proposals: Proposal[]; notes: string } {
  if (!raw) return { proposals: [], notes: "" };
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return { proposals: [], notes: "" };
  let parsed: { skills?: unknown; notes?: unknown };
  try {
    parsed = JSON.parse(body.slice(start, end + 1));
  } catch {
    return { proposals: [], notes: "" };
  }
  const list = Array.isArray(parsed.skills) ? parsed.skills : [];
  const proposals: Proposal[] = [];
  for (const item of list as ProposedSkill[]) {
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const description = typeof item.description === "string" ? item.description.trim() : "";
    const instructions = typeof item.instructions === "string" ? item.instructions.trim() : "";
    if (!name || !description || !instructions) continue;
    const evidence: Proposal["evidence"] = [];
    if (Array.isArray(item.evidence)) {
      for (const e of item.evidence as Record<string, unknown>[]) {
        const ref = typeof e?.ref === "string" ? e.ref : "";
        const chat = typeof e?.chat === "string" ? e.chat : "";
        if (!ref || !chat) continue;
        evidence.push({
          ref,
          chat,
          reading: typeof e?.reading === "string" ? e.reading : "",
        });
      }
    }
    proposals.push({
      name,
      description,
      instructions,
      evidence,
      whyNow: typeof item.why_now === "string" ? item.why_now : "",
    });
  }
  return { proposals, notes: typeof parsed.notes === "string" ? parsed.notes : "" };
}

export type VetOutcome = { ok: true } | { ok: false; reason: string };

/**
 * Everything that must be true before a proposal becomes a skill.
 *
 * Kept separate from the run loop and exported, so the bar can be tested
 * directly with no model, no clock, and no filesystem — and so a future
 * change to the bar has somewhere obvious to go.
 */
export function vetProposal(args: {
  proposal: Proposal;
  sample: SampledAsk[];
  existing: Record<string, InstallRecord>;
  existingNames: string[];
  /** Names already retired. A retirement that can be undone by the next
   *  pass writing the same skill again is not a retirement. */
  retiredNames?: string[];
  contacts: ContactBook;
  /** The assistant's own names — allowed to appear in its own skills. */
  selfNames?: string[];
  /** Who is in a chat (chat.db); see hasUnrelatedPair. */
  membersOf?: (chat: string) => string[];
}): VetOutcome {
  const { proposal, sample, existingNames, contacts } = args;

  if (!isValidSkillName(proposal.name)) {
    return { ok: false, reason: `invalid name "${proposal.name}"` };
  }
  if (existingNames.includes(proposal.name)) {
    return { ok: false, reason: `"${proposal.name}" already exists` };
  }
  if (args.retiredNames?.includes(proposal.name)) {
    return { ok: false, reason: `"${proposal.name}" was retired before — not writing it again` };
  }

  // Evidence must be real. A model asked for citations will supply citations;
  // the question is whether they point at anything. Refs are checked against
  // the sample it was actually shown, so an invented ref cannot vouch for an
  // invented pattern.
  const sampleRefs = new Map(sample.map((s) => [s.ref, s]));
  const people = new Set<string>();
  const chats = new Set<string>();
  let realRefs = 0;
  for (const e of proposal.evidence) {
    const ask = sampleRefs.get(e.ref);
    if (!ask) continue;
    realRefs++;
    people.add(ask.sender);
    chats.add(ask.chat);
  }
  if (realRefs < MIN_OCCURRENCES) {
    return {
      ok: false,
      reason: `only ${realRefs} of ${proposal.evidence.length} cited refs exist in the sample (need ${MIN_OCCURRENCES})`,
    };
  }
  if (people.size < MIN_PEOPLE) {
    return {
      ok: false,
      reason: `evidence comes from ${people.size} person(s), need ${MIN_PEOPLE} — this is one person's habit`,
    };
  }
  if (chats.size < MIN_CHATS) {
    return {
      ok: false,
      reason: `evidence spans ${chats.size} chat(s), need ${MIN_CHATS} — this is one room's habit`,
    };
  }
  const askers = proposal.evidence.flatMap((e) => {
    const ask = sampleRefs.get(e.ref);
    return ask ? [{ person: ask.sender, chat: ask.chat }] : [];
  });
  if (!hasUnrelatedPair(askers, args.membersOf)) {
    return {
      ok: false,
      reason:
        "everyone behind it asked in a room another of them is in — this is one circle's habit",
    };
  }

  const text = `${proposal.name}\n${proposal.description}\n${proposal.instructions}`;
  const leaks = findLeaks(text, contacts, args.selfNames ?? [], {
    personaDir: PERSONA_DIR,
  });
  if (leaks.length > 0) {
    return { ok: false, reason: `carries personal detail: ${describeLeaks(leaks)}` };
  }

  return { ok: true };
}

/** How many curated skills exist right now. */
function curatedCount(db: Record<string, InstallRecord>): number {
  return Object.values(db).filter((r) => categoryOf(r) === "curated").length;
}

/**
 * One curator pass. Returns what happened rather than throwing — this is
 * enrichment, and a curator that can break a daemon is not worth having.
 */
export async function runCurator(deps: CuratorDeps): Promise<CuratorOutcome> {
  const cfg = deps.config.skill_curator;
  const now = deps.now ?? Date.now;
  if (!cfg.enabled) return { ran: false, reason: "disabled" };

  const db = readDb(deps.dbPath);
  if (curatedCount(db.skills) >= cfg.max_curated_skills) {
    return {
      ran: false,
      reason: `at the ceiling of ${cfg.max_curated_skills} curated skills`,
      atCeiling: true,
    };
  }

  const recallPath = join(deps.dataDir, "db", "recall.sqlite");
  const sinceMs = now() - cfg.lookback_days * 86_400_000;
  let sample: SampledAsk[];
  try {
    sample = sampleRecentAsks(recallPath, {
      sinceMs,
      personOf: (h) => personKey(deps.contacts, h),
    });
  } catch (err) {
    return { ran: false, reason: `could not read the recall index: ${(err as Error).message}` };
  }

  const distinctChats = new Set(sample.map((s) => s.chat)).size;
  const people = [...new Set(sample.map((s) => s.sender))];
  if (people.length < MIN_PEOPLE || distinctChats < MIN_CHATS) {
    return {
      ran: false,
      reason: `only ${people.length} person(s) in ${distinctChats} chat(s) in the window — nothing to compare`,
    };
  }
  const membersOf = chatMembers(deps.chatDb, deps.contacts);
  if (
    !hasUnrelatedPair(
      sample.map((s) => ({ person: s.sender, chat: s.chat })),
      membersOf,
    )
  ) {
    return { ran: false, reason: "everyone in the window shares a room — nothing to compare" };
  }
  // Opaque per-run ids, so the model can tell people apart without seeing a
  // handle (the leak scan is the backstop, not the plan).
  const personId = new Map(people.map((p, i) => [p, `p${i + 1}`]));

  const catalogue = Object.entries(db.skills)
    .map(([name, r]) => `  • ${name} — ${r.source}`)
    .join("\n");
  // Retired skills are shown so the curator does not rediscover the same
  // pattern it already got wrong. It mines the same corpus every pass, so
  // without this a bad idea recurs forever.
  const graveyard = Object.values(db.retired ?? {})
    .map((r) => `  • ${r.name} — ${r.description || "(no description)"} [retired: ${r.reason}]`)
    .join("\n");

  const userPrompt = [
    "EXISTING SKILL CATALOGUE (do not duplicate any of these):",
    catalogue || "  (none)",
    "",
    "ALREADY TRIED AND RETIRED — do not propose these again, or a variation:",
    graveyard || "  (none)",
    "",
    `SAMPLE — ${sample.length} asks from ${people.length} people across ${distinctChats} chats, last ${cfg.lookback_days} days:`,
    ...sample.map(
      (s) => `[${s.ref}] (chat ${chatTag(s.chat)}, person ${personId.get(s.sender)}) ${s.text}`,
    ),
  ].join("\n");

  const run = deps.runModel ?? runModelOneShot;
  const started = now();
  const r = await run({
    args: [
      "--model",
      cfg.model,
      "--permission-mode",
      "bypassPermissions",
      "--append-system-prompt",
      CURATOR_PROMPT,
    ],
    input: userPrompt,
    timeoutMs: CURATOR_TIMEOUT_MS,
  });
  recordSpend(deps.dataDir, {
    sessionKey: "curator",
    subsystem: "skill-curator",
    model: r.model ?? cfg.model,
    costUsd: r.costUsd,
    planTokens: r.planTokens,
    durMs: r.durationMs,
  });
  if (!r.ok) {
    return { ran: false, reason: `model call failed: ${r.error ?? "unknown"}` };
  }

  const { proposals, notes } = parseProposals(r.text);
  const rejected: string[] = [];
  const existingNames = Object.keys(db.skills);

  for (const proposal of proposals) {
    const vet = vetProposal({
      proposal,
      sample,
      existing: db.skills,
      existingNames,
      retiredNames: Object.keys(db.retired ?? {}),
      contacts: deps.contacts,
      selfNames: deps.config.identity.names,
      membersOf,
    });
    if (!vet.ok) {
      rejected.push(`${proposal.name}: ${vet.reason}`);
      continue;
    }

    const authored = authorSkill({
      name: proposal.name,
      description: proposal.description,
      instructions: proposal.instructions,
      // Instructions only — see the header. A curated skill never ships code.
      extraFiles: [],
      scope: null,
      originScope: null,
      opts: {
        skillsRoot: curatedSkillsRoot(deps.skillsRoot),
        dbPath: deps.dbPath,
        requireApprovalForScripts: deps.config.skills_marketplace.require_approval_for_scripts,
      },
    });
    if (!authored.ok) {
      rejected.push(`${proposal.name}: ${authored.reason}`);
      continue;
    }

    // Re-read: authorSkill wrote the record, and stamping curated provenance
    // on a stale copy would drop it.
    const after = readDb(deps.dbPath);
    const record = after.skills[proposal.name];
    if (record) {
      record.category = "curated";
      record.source = "curated";
      record.scope = null;
      record.origin_scope = null;
      record.provenance = [
        `why: ${proposal.whyNow}`,
        ...proposal.evidence.map((e) => {
          const ask = sample.find((a) => a.ref === e.ref);
          return `${e.ref} (chat ${ask ? chatTag(ask.chat) : "unknown"}) — ${e.reading}`;
        }),
      ];
      writeDb(deps.dbPath, after);
    }

    log.info("skill-curator", "wrote a curated skill", {
      name: proposal.name,
      evidence: proposal.evidence.length,
      sample: sample.length,
      chats: distinctChats,
      cost_usd: r.costUsd ?? 0,
      dur_ms: now() - started,
    });
    return { ran: true, created: proposal.name, considered: sample.length, rejected };
  }

  log.info("skill-curator", "no new skill this run", {
    sample: sample.length,
    chats: distinctChats,
    proposals: proposals.length,
    rejected: rejected.length,
    notes: notes.slice(0, 160),
    cost_usd: r.costUsd ?? 0,
  });
  return { ran: true, created: null, considered: sample.length, rejected };
}

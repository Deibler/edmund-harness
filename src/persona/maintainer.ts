import { basename } from "node:path";
import type { Config } from "../config/config.ts";
import type { CronStore } from "../cron/store.ts";
import type { ChatDb } from "../imessage/db.ts";
import { getRecentMessages } from "../imessage/history.ts";
import { getChatDisplayName } from "../imessage/participants.ts";
import { mergeLines } from "../imessage/side-transcript.ts";
import { runModelOneShot } from "../model/one-shot.ts";
import { groupFilePath, personFilePath } from "../model/persona.ts";
import type { ContactBook } from "../sessions/contacts.ts";
import {
  type SessionKey,
  chatIdFromKey,
  isGroupSession,
  isSmsSession,
  profileIdFromKey,
} from "../sessions/key.ts";
import type { StateStore } from "../sessions/store.ts";
import { recordSpend } from "../spend/ledger.ts";
import { easternDateTime, homeWallClockMs } from "../util/clock.ts";
import { log } from "../util/log.ts";
import {
  archiveGroupFile,
  archivePersonFile,
  archiveRewriteDrops,
  archiveSupersededLines,
  archivedObservationCount,
  personArchivableSections,
  reconcileRewrite,
} from "./archive.ts";
import { GROUP_CONSOLIDATION_PROMPT, consolidatePerson, shouldConsolidate } from "./consolidate.ts";
import { readPersonFile, writePersonFile } from "./crud.ts";
import { type GroupSection, appendGroupNote, readGroupFile, writeGroupFile } from "./groups.ts";
import { type SettledInput, type SettledSubject, parseSettledInputs, settle } from "./settled.ts";
import { type PersonSection, appendPersonNote } from "./write-note.ts";
import type { HistoryLine } from "../imessage/types.ts";

/**
 * Background pass that keeps `persona/people/<handle>.md` (for DMs) and
 * `persona/groups/<slug>.md` (for groups) current. Triggered post-reply
 * from `PersonMaintainer.onMainReplied`; runs independently of the brown-
 * nose ghost so the operator can disable proactive outreach without
 * losing memory hygiene.
 *
 * Flow:
 *   1. Resolve subject (handle for DMs, chatGuid for groups).
 *   2. Load current file body (scaffold if absent).
 *   3. Pull the last N messages from the conversation’s transport.
 *   4. Ask Haiku what should be added — JSON output, conservative rubric.
 *   5. Apply: either append per-section notes (cheap path, idempotent) or
 *      do a full rewrite (rare, only when the model thinks the file is
 *      stale enough to need restructuring).
 *
 * Failures are swallowed and logged — maintenance is enrichment, never
 * on a critical path.
 */

const MAINTAINER_TIMEOUT_MS = 90_000;
/** The consolidation pass reads the whole file plus its archived observations
 *  and runs on the judgment model (Opus); 90 s timed out 13 of its first 20
 *  calls. It runs off the reply path, so waiting longer costs nobody. */
const CONSOLIDATION_TIMEOUT_MS = 300_000;

const DM_SECTIONS: PersonSection[] = [
  "who-they-are",
  "our-dynamic",
  "what-ive-learned",
  "shared-history",
  "open-items",
];

const GROUP_SECTIONS: GroupSection[] = [
  "whos-in-it",
  "group-dynamic",
  "recurring-topics",
  "open-items",
  "shared-history",
];

const DM_SECTION_RUBRIC = [
  "Sections you can append to (use these exact slugs in the JSON `section` field):",
  "  • who-they-are     — durable background, role, what they care about. Add only when a stable trait emerged.",
  "  • our-dynamic      — how this person talks to you, your posture with them. Add when a tone pattern is clear.",
  "  • what-ive-learned — recurring preferences, quirks, repeated topics. The most common bucket.",
  "  • shared-history   — dated events worth remembering (a milestone, a launch, a trip they went on). One bullet per event.",
  "  • open-items       — promises, follow-ups, anything in flight. Add when made; when one is closed, supersede it and add a settled entry.",
].join("\n");

const GROUP_SECTION_RUBRIC = [
  "Sections you can append to (use these exact slugs in the JSON `section` field):",
  "  • whos-in-it       — who's in the room, their relationship to each other. Add when a new participant established themselves.",
  "  • group-dynamic    — the vibe, in-jokes, recurring shorthand, who tends to drive the chat. Add when a pattern is clear.",
  "  • recurring-topics — themes the group keeps revisiting. Add only when a topic is genuinely recurring, not one-off.",
  "  • open-items       — shared plans, group-level follow-ups, decisions pending.",
  "  • shared-history   — dated group events worth remembering.",
].join("\n");

const SYSTEM_PROMPT_COMMON = `You are a background memory maintainer. After each conversation,
you review the recent exchange against the current persona file and decide
what (if anything) is worth adding. You are NOT writing replies to the user;
the main model already handled that. Your only job is to keep the persona
file current and accurate.

Output ONE valid JSON object — nothing else, no prose, no markdown fences.
Schema:
{
  "notes": [{ "section": "<slug>", "note": "<short prose>" }, ...],
  "supersede": [{ "old": "<existing line, quoted exactly>", "section": "<slug>", "new": "<corrected note>" | null }, ...],
  "settled": [{ "status": "decided" | "ruled-out" | "told" | "done", "about": "<short name>", "note": "<what was settled, and why>", "replaces": null | "<exact old dated bullet>" }, ...],
  "deadlines": [{ "what": "<the commitment, short>", "due": "YYYY-MM-DD", "deliverable": "<what to have ready>" }, ...],
  "full_rewrite": null | "<full new markdown body>",
  "reason": "<one-line explanation, for the maintainer log>"
}

Corrections REPLACE, they do not stack. When the exchange shows an existing
line is wrong, outdated or no longer true, put it in "supersede" instead of
adding a note that contradicts it:
- "old": the existing line's text, quoted exactly as it appears in the file
  (enough of it to match that one line; the date prefix may be left off).
- "new": the corrected note for "section", or null to retire the line.
Settled: what the exchange CLOSED goes in "settled", never in "notes". These
are kept in front of the assistant so that it does not bring a closed thing
back as if it were new.
- decided: a choice made (what was chosen, and over what).
- ruled-out: something looked into and found wrong, dead, already known or
  not wanted, and why.
- told: something the assistant pitched, suggested, sent or advised, and how
  it was taken (accepted, turned down, corrected).
- done: a task or promise finished, and where the result is.
"about" is the short name the thing will be called by when it comes up again:
two or three words where they will do, the thing itself as a message, a file
or a search result would write it ("harbour crane", "thai place on 5th",
"instant payout fee"). Never the task ("the research") and not the kind of
thing it is ("harbour crane", not "harbour crane lead"). The entry is found
by these words, so a word nobody will say again loses it. One thing per
entry: three leads ruled out are three entries, each under its own name.
"note" is one or two sentences, at most 280 characters, specific enough that
the assistant will not redo it or offer it again.
The test: would the assistant embarrass itself by raising this again as new?
A correction of something it said, a suggestion turned down, a lead that went
nowhere, a question already answered: yes. Small talk: no.
Read the file's "Settled" section first. Do not repeat an entry that is there
under the same name; give one again only when the verdict changed, and it
replaces the old one. If the decision itself changed but the status stayed
the same, copy the entire previous dated bullet, including its leading dash,
into "replaces". Only do this for an explicit correction in this exchange,
never a paraphrase. For other entries omit "replaces".
When the exchange closes an open-items line, retire
that line in "supersede" ("new": null) and add the settled entry.

Deadlines: list a dated commitment only when the exchange states the date
outright, either the person's own deadline ("grant application due Nov 13",
"rent renewal by the 1st") or something the assistant promised by a day ("I'll
have the compliance reply ready Thursday"). "deliverable" names the thing to
draft (the reply, the form answers, the message to their director), not "a
reminder". A turn is scheduled the day before to draft it. Never guess a date.

Supersede when someone corrects a fact (dates, names, numbers), a
recommendation was retracted, a plan was cancelled or done, or an open item
resolved. When something ENDS (a death, a job, a club, a trip, a treatment),
retire every line that assumes it continues: medication courses, reminders,
"ask about" items, jokes about them. A stale line in the file is repeated as
fact on every later turn; one that contradicts its own correction lower down
has already produced a résumé with the wrong dates.

Conservatism is the default:
- If the exchange added nothing durable, return {"notes": [], "supersede": [], "settled": [], "full_rewrite": null, "reason": "nothing new worth noting"}. That is the correct output most of the time.
- A note must be DURABLE — true after this conversation ends. "They love sourdough" is durable; "they're hungry right now" is not.
- A note must be GROUNDED — visible in the recent exchange. Do not invent or infer from absence.
- A note must be NEW — read the current file carefully. If the same fact (or a near-paraphrase) is already there, do not re-add. The append path is de-duped by exact text but you should also catch semantic dupes.
- Each note ≤ 140 chars, plain prose, no bullets/headers/markdown.
- PRIVACY: never write secrets, confidences, medical details, financial details, anything embarrassing if it surfaced in another conversation. When in doubt, skip.

Use full_rewrite ONLY when the file is genuinely stale (duplicated bullets,
contradictions, obsolete open-items that resolved long ago). It backs up the
prior version so it's recoverable, but it's the heavy path — prefer notes[].`;

export type MaintenanceDeps = {
  config: Config;
  state: StateStore;
  chatDb: ChatDb;
  contacts: ContactBook;
  /** Where dated commitments get their drafting turn. Absent in tests. */
  crons?: CronStore;
  voice?: ReadonlyMap<string, string>;
  isExcludedSession?: (key: SessionKey) => boolean;
  sms?: {
    history: (conversationId: string, limit: number) => ReturnType<typeof getRecentMessages>;
    groupInfo: (sid: string) => { friendlyName: string | null } | null;
  };
};

export type MaintenanceResult =
  | { ok: true; subject: string; appliedNotes: number; rewrote: boolean; reason: string }
  | { ok: false; reason: string };

export function reviewedThrough(
  lastInboundMs: number,
  history: ReadonlyArray<{ timestampMs: number; fromMe: boolean }>,
): number {
  return Math.min(lastInboundMs, lastFromThem(history));
}

const lastFromThem = (lines: ReadonlyArray<{ timestampMs: number; fromMe: boolean }>): number =>
  Math.max(0, ...lines.filter((m) => !m.fromMe).map((m) => m.timestampMs));

/** What someone said in the tasks they opened on the website: about them as much as the rest. */
const linesInTasks = (
  sessionKey: SessionKey,
  limit: number,
  deps: Pick<MaintenanceDeps, "chatDb">,
): HistoryLine[] =>
  deps.chatDb.side?.inTasks(sessionKey, Number.MAX_SAFE_INTEGER, limit) ?? [];

export function maintenanceHistory(
  sessionKey: SessionKey,
  chatGuid: string,
  limit: number,
  deps: Pick<MaintenanceDeps, "sms" | "chatDb" | "voice">,
) {
  if (isSmsSession(sessionKey)) {
    const lines = deps.sms?.history(chatIdFromKey(sessionKey), limit) ?? [];
    return lines.map((line) => {
      const speech = !line.fromMe && line.msgGuid && deps.voice?.get(line.msgGuid);
      return speech ? { ...line, text: [line.text, speech].filter(Boolean).join(" ") } : line;
    });
  }
  return getRecentMessages(
    deps.chatDb,
    chatGuid,
    currentHighWaterRowId(deps.chatDb) + 1,
    limit,
    deps.voice ?? new Map(),
  );
}

export async function runMaintenance(
  sessionKey: SessionKey,
  deps: MaintenanceDeps,
): Promise<MaintenanceResult> {
  const cfg = deps.config.people_maintainer;
  if (!cfg.enabled) return { ok: false, reason: "disabled" };
  if (deps.isExcludedSession?.(sessionKey)) return { ok: false, reason: "excluded session" };

  const session = deps.state.getSession(sessionKey);
  if (!session) return { ok: false, reason: "no session row" };

  const lastMaintainedMs = deps.state.getLastMaintainedAtMs(sessionKey);
  const inTasks = linesInTasks(sessionKey, cfg.recent_messages, deps);
  const lastHeardMs = Math.max(session.lastInboundMs, lastFromThem(inTasks));
  if (lastHeardMs <= lastMaintainedMs) {
    return { ok: false, reason: "no new messages since last run" };
  }

  const chatGuid = session.chatGuid;
  const history = mergeLines(
    maintenanceHistory(sessionKey, chatGuid, cfg.recent_messages, deps),
    inTasks,
    cfg.recent_messages,
  );
  if (!history.length) return { ok: false, reason: "no messages on this line" };

  // Only advance through inbound messages actually included in this prompt.
  const reviewedThroughMs = reviewedThrough(lastHeardMs, history);
  if (reviewedThroughMs <= lastMaintainedMs)
    return { ok: false, reason: "no new inbound in history" };
  const isGroup = isGroupSession(sessionKey);
  if (isGroup) {
    return runGroupMaintenance({
      sessionKey,
      chatGuid: profileIdFromKey(sessionKey),
      history,
      deps,
      cfg,
      reviewedThroughMs,
    });
  }
  return runDmMaintenance({ sessionKey, chatGuid, history, deps, cfg, reviewedThroughMs });
}

async function runDmMaintenance(args: {
  sessionKey: SessionKey;
  chatGuid: string;
  history: ReturnType<typeof getRecentMessages>;
  reviewedThroughMs: number;
  deps: MaintenanceDeps;
  cfg: Config["people_maintainer"];
}): Promise<MaintenanceResult> {
  const { sessionKey, history, deps, cfg } = args;
  const handle = profileIdFromKey(sessionKey);
  const displayName = deps.contacts.displayName(handle);
  const current = readPersonFile(handle);
  const currentBody = current?.body ?? "(no file yet — will be scaffolded on first write)";

  const prompt = buildPrompt({
    mode: "dm",
    subject: displayName ?? handle,
    currentBody,
    history,
    deps,
  });

  const raw = await spawnMaintainerModel(cfg.model, SYSTEM_PROMPT_COMMON, prompt, {
    dataDir: deps.config.paths.data_dir,
    sessionKey,
  });
  if (raw === null) return { ok: false, reason: "maintainer model call failed" };

  const parsed = parseOutput(raw, DM_SECTIONS);
  if (!parsed) return { ok: false, reason: "parse failed" };

  const settled = settleMaintenance(parsed, cfg.dry_run, {
    rewrite: (rewrite) =>
      applyFullRewrite(
        current,
        () => readPersonFile(handle),
        rewrite,
        (body) => writePersonFile({ handle, displayName, body }),
        `dm:${shortHandle(handle)}`,
      ),
    schedule: () => {
      if (deps.crons && parsed.deadlines.length > 0)
        scheduleDeadlines(deps.crons, sessionKey, parsed.deadlines);
    },
    stamp: () => deps.state.setLastMaintainedAtMs(sessionKey, args.reviewedThroughMs),
  });
  if (settled.kind === "dry-run") {
    log.info("maintainer", `dm:${shortHandle(handle)} → dry-run`, {
      proposed_notes: parsed.notes.length,
      rewrite: parsed.fullRewrite ? "yes" : "no",
      reason: parsed.reason,
    });
    return { ok: true, subject: handle, appliedNotes: 0, rewrote: false, reason: parsed.reason };
  }
  if (settled.kind === "not-applied") return { ok: false, reason: "rewrite not applied" };
  if (settled.kind === "rewrote") {
    log.info("maintainer", `dm:${shortHandle(handle)} → full rewrite`, {
      chars: settled.written.length,
      reason: parsed.reason,
    });
    return {
      ok: true,
      subject: handle,
      appliedNotes: parsed.notes.length,
      rewrote: true,
      reason: parsed.reason,
    };
  }

  const replacements = applySupersessions(
    parsed.supersede,
    () => readPersonFile(handle),
    (body) => writePersonFile({ handle, displayName, body }),
    `dm:${shortHandle(handle)}`,
  );
  let applied = 0;
  for (const n of [...replacements, ...parsed.notes]) {
    try {
      appendPersonNote({
        handle,
        displayName,
        section: n.section as PersonSection,
        note: n.note,
      });
      applied++;
    } catch (err) {
      log.warn("maintainer", "append failed", { handle, err: (err as Error).message });
    }
  }
  applied += applySettled(
    { kind: "person", handle, displayName },
    parsed.settled,
    `dm:${shortHandle(handle)}`,
  );
  // CONSOLIDATE BEFORE ARCHIVING. The order matters and was wrong: archiving
  // moves the oldest observations out, so running it first hands the
  // consolidator a view the archiver has already thinned — it would derive the
  // rules for a person from a file with that person's history removed.
  //
  // Principles are also what makes the archiving below safe to widen. They
  // persist and are revised across passes, so knowledge earned from an
  // observation survives that observation leaving the live file, and the
  // evidence dates still resolve because the archive is recall-indexed.
  const before = readPersonFile(handle);
  await consolidateThenArchive({
    subject: `dm:${shortHandle(handle)}`,
    due: Boolean(
      before?.body && shouldConsolidate(before.body, archivedObservationCount(before.path)),
    ),
    consolidate: () =>
      consolidatePerson(handle, (system, user) =>
        spawnMaintainerModel(
          judgmentModel(cfg),
          system,
          user,
          { dataDir: deps.config.paths.data_dir, sessionKey },
          CONSOLIDATION_TIMEOUT_MS,
        ),
      ),
    // Size gate, AFTER consolidation. Once the file has principles, "Our
    // Dynamic" joins the archivable sections — that section is the principles
    // in undistilled form ("he pings until answered", "his cut ships"), so
    // keeping both live pays twice for the same knowledge. It stays exempt
    // until the rules actually exist. `Who They Are` is never archived:
    // identity, medical history and methodology are not something a rule
    // encodes.
    archive: () => {
      const body = readPersonFile(handle)?.body ?? "";
      archivePersonFile(
        basename(personFilePath(handle)),
        undefined,
        personArchivableSections(body),
      );
    },
  });
  log.info("maintainer", `dm:${shortHandle(handle)} → +${applied} notes`, {
    reason: parsed.reason,
  });
  return {
    ok: true,
    subject: handle,
    appliedNotes: applied,
    rewrote: false,
    reason: parsed.reason,
  };
}

async function runGroupMaintenance(args: {
  sessionKey: SessionKey;
  chatGuid: string;
  history: ReturnType<typeof getRecentMessages>;
  reviewedThroughMs: number;
  deps: MaintenanceDeps;
  cfg: Config["people_maintainer"];
}): Promise<MaintenanceResult> {
  const { sessionKey, chatGuid, history, deps, cfg } = args;
  const displayName = isSmsSession(sessionKey)
    ? (deps.sms?.groupInfo(chatIdFromKey(sessionKey))?.friendlyName ?? null)
    : getChatDisplayName(deps.chatDb, chatGuid);
  const current = readGroupFile(chatGuid);
  const currentBody = current?.body ?? "(no file yet — will be scaffolded on first write)";

  const prompt = buildPrompt({
    mode: "group",
    subject: displayName ?? chatGuid.slice(0, 12),
    currentBody,
    history,
    deps,
  });

  const raw = await spawnMaintainerModel(cfg.model, SYSTEM_PROMPT_COMMON, prompt, {
    dataDir: deps.config.paths.data_dir,
    sessionKey,
  });
  if (raw === null) return { ok: false, reason: "maintainer model call failed" };

  const parsed = parseOutput(raw, GROUP_SECTIONS);
  if (!parsed) return { ok: false, reason: "parse failed" };

  const settled = settleMaintenance(parsed, cfg.dry_run, {
    rewrite: (rewrite) =>
      applyFullRewrite(
        current,
        () => readGroupFile(chatGuid),
        rewrite,
        (body) => writeGroupFile({ chatGuid, displayName, body }),
        `group:${shortGuid(chatGuid)}`,
      ),
    schedule: () => {
      if (deps.crons && parsed.deadlines.length > 0)
        scheduleDeadlines(deps.crons, sessionKey, parsed.deadlines);
    },
    stamp: () => deps.state.setLastMaintainedAtMs(sessionKey, args.reviewedThroughMs),
  });
  if (settled.kind === "dry-run") {
    log.info("maintainer", `group:${shortGuid(chatGuid)} → dry-run`, {
      proposed_notes: parsed.notes.length,
      rewrite: parsed.fullRewrite ? "yes" : "no",
      reason: parsed.reason,
    });
    return { ok: true, subject: chatGuid, appliedNotes: 0, rewrote: false, reason: parsed.reason };
  }
  if (settled.kind === "not-applied") return { ok: false, reason: "rewrite not applied" };
  if (settled.kind === "rewrote") {
    log.info("maintainer", `group:${shortGuid(chatGuid)} → full rewrite`, {
      chars: settled.written.length,
      reason: parsed.reason,
    });
    return {
      ok: true,
      subject: chatGuid,
      appliedNotes: parsed.notes.length,
      rewrote: true,
      reason: parsed.reason,
    };
  }

  const replacements = applySupersessions(
    parsed.supersede,
    () => readGroupFile(chatGuid),
    (body) => writeGroupFile({ chatGuid, displayName, body }),
    `group:${shortGuid(chatGuid)}`,
  );
  let applied = 0;
  for (const n of [...replacements, ...parsed.notes]) {
    try {
      appendGroupNote({
        chatGuid,
        displayName,
        section: n.section as GroupSection,
        note: n.note,
      });
      applied++;
    } catch (err) {
      log.warn("maintainer", "append failed", { chatGuid, err: (err as Error).message });
    }
  }
  applied += applySettled(
    { kind: "group", chatGuid, displayName },
    parsed.settled,
    `group:${shortGuid(chatGuid)}`,
  );
  // Consolidate before archiving, same ordering and same reason as the DM
  // path: the archiver thins the file, so running it first would derive this
  // room's rules from a view with the room's history removed.
  //
  // The GROUP prompt is used, not the DM one. A group's register is contagious
  // and a pass that only asked "what works in this room" would read a bad
  // afternoon as evidence that the room trades insults and write that down as
  // doctrine — turning a drift into a personality. The group prompt separates
  // how the room works from how Edmund behaves in it, and asks him to correct
  // his own drift rather than ratify it.
  const before = readGroupFile(chatGuid);
  await consolidateThenArchive({
    subject: `group:${shortGuid(chatGuid)}`,
    due: Boolean(
      before?.body && shouldConsolidate(before.body, archivedObservationCount(before.path)),
    ),
    consolidate: () =>
      consolidatePerson(
        chatGuid,
        (system, user) =>
          spawnMaintainerModel(
            judgmentModel(cfg),
            system,
            user,
            { dataDir: deps.config.paths.data_dir, sessionKey },
            CONSOLIDATION_TIMEOUT_MS,
          ),
        GROUP_CONSOLIDATION_PROMPT,
        groupFilePath,
        "group",
      ),
    // Same size gate as person files: aged Group Dynamic / Shared History
    // bullets move to the append-only archive once the file is oversized.
    archive: () => archiveGroupFile(basename(groupFilePath(chatGuid))),
  });
  log.info("maintainer", `group:${shortGuid(chatGuid)} → +${applied} notes`, {
    reason: parsed.reason,
  });
  return {
    ok: true,
    subject: chatGuid,
    appliedNotes: applied,
    rewrote: false,
    reason: parsed.reason,
  };
}

function buildPrompt(args: {
  mode: "dm" | "group";
  subject: string;
  currentBody: string;
  history: ReturnType<typeof getRecentMessages>;
  deps: MaintenanceDeps;
}): string {
  const rubric = args.mode === "dm" ? DM_SECTION_RUBRIC : GROUP_SECTION_RUBRIC;
  const speakerTagged = args.history
    .map((m) => {
      const who = m.fromMe
        ? "Edmund"
        : (args.deps.contacts.label(m.fromHandle) ?? m.fromHandle ?? "?");
      const ts = easternDateTime(new Date(m.timestampMs));
      return `[${ts}] ${who}: ${m.text.replace(/\s+/g, " ").slice(0, 400)}`;
    })
    .join("\n");

  return [
    `Subject: ${args.subject} (${args.mode === "dm" ? "1-on-1 DM" : "group chat"})`,
    "",
    rubric,
    "",
    "=== Current persona file ===",
    args.currentBody,
    "",
    "=== Recent exchange (chronological, most recent last) ===",
    speakerTagged,
    "",
    "=== Your task ===",
    'Compare the recent exchange to the current file. Return the JSON object as specified in the system prompt. Default to {"notes": [], "full_rewrite": null, "reason": "..."} when nothing durable emerged.',
  ].join("\n");
}

export type Supersession = { old: string; section: string; replacement: string | null };
export type Deadline = { what: string; due: string; deliverable: string };

export function parseOutput(
  raw: string,
  validSections: string[],
): {
  notes: Array<{ section: string; note: string }>;
  supersede: Supersession[];
  settled: SettledInput[];
  deadlines: Deadline[];
  fullRewrite: string | null;
  reason: string;
} | null {
  // Strip code fences if the model wrapped its JSON despite instructions.
  const stripped = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  let obj: unknown;
  try {
    obj = JSON.parse(stripped);
  } catch {
    log.warn("maintainer", "JSON parse failed", { preview: stripped.slice(0, 200) });
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const notesRaw = Array.isArray(o.notes) ? o.notes : [];
  const notes: Array<{ section: string; note: string }> = [];
  for (const n of notesRaw) {
    if (!n || typeof n !== "object") continue;
    const nn = n as Record<string, unknown>;
    const section = typeof nn.section === "string" ? nn.section : "";
    const note = typeof nn.note === "string" ? nn.note.trim() : "";
    if (!section || !note) continue;
    if (!validSections.includes(section)) {
      log.debug?.("maintainer", "dropping note with invalid section", { section });
      continue;
    }
    notes.push({ section, note });
  }
  const supersede: Supersession[] = [];
  for (const x of Array.isArray(o.supersede) ? o.supersede : []) {
    if (!x || typeof x !== "object") continue;
    const xx = x as Record<string, unknown>;
    const oldText = typeof xx.old === "string" ? xx.old.trim() : "";
    if (oldText.length < 8) continue;
    const section = typeof xx.section === "string" ? xx.section : "";
    const replacement = typeof xx.new === "string" && xx.new.trim() ? xx.new.trim() : null;
    if (replacement && !validSections.includes(section)) continue;
    supersede.push({ old: oldText, section, replacement });
  }
  const fullRewrite =
    typeof o.full_rewrite === "string" && o.full_rewrite.trim().length > 0 ? o.full_rewrite : null;
  const reason = typeof o.reason === "string" ? o.reason : "";
  const deadlines: Deadline[] = [];
  for (const x of Array.isArray(o.deadlines) ? o.deadlines : []) {
    if (!x || typeof x !== "object") continue;
    const xx = x as Record<string, unknown>;
    const what = typeof xx.what === "string" ? xx.what.trim() : "";
    const due = typeof xx.due === "string" ? xx.due.trim() : "";
    const deliverable = typeof xx.deliverable === "string" ? xx.deliverable.trim() : "";
    if (what.length < 4 || !/^\d{4}-\d{2}-\d{2}$/.test(due)) continue;
    deadlines.push({ what, due, deliverable });
  }
  const settled = parseSettledInputs(o.settled);
  if (settled.dropped.length > 0) {
    log.warn("maintainer", "dropped settled entries that would not read back", {
      why: settled.dropped.slice(0, 5),
    });
  }
  return { notes, supersede, settled: settled.entries, deadlines, fullRewrite, reason };
}

/**
 * Write what the pass found closed. An entry the assistant already made
 * under the same name and status stands as written; a changed verdict
 * replaces it. Returns how many were written.
 */
export function applySettled(
  subject: SettledSubject,
  entries: SettledInput[],
  label: string,
  write: typeof settle = settle,
): number {
  let written = 0;
  for (const entry of entries) {
    try {
      if (write(subject, entry, { keepSameStatus: true }).written) written++;
    } catch (err) {
      log.warn("maintainer", "settled entry not written", {
        subject: label,
        err: (err as Error).message,
      });
    }
  }
  return written;
}

/**
 * What a pass does with a parsed answer before any notes are appended, and
 * when it records the exchange as maintained (`stamp`). A dry run records it
 * and writes nothing. A rewrite is recorded only once it landed: one that
 * was skipped or failed leaves the exchange unmaintained, so the next pass
 * tries again. Otherwise the exchange is recorded and the caller appends
 * the notes (`append`).
 */
export function settleMaintenance(
  parsed: { fullRewrite: string | null },
  dryRun: boolean,
  io: { rewrite: (body: string) => string | null; schedule?: () => void; stamp: () => void },
):
  | { kind: "dry-run" }
  | { kind: "rewrote"; written: string }
  | { kind: "not-applied" }
  | { kind: "append" } {
  if (dryRun) {
    io.stamp();
    return { kind: "dry-run" };
  }
  if (parsed.fullRewrite) {
    const written = io.rewrite(parsed.fullRewrite);
    if (written === null) return { kind: "not-applied" };
    io.schedule?.();
    io.stamp();
    return { kind: "rewrote", written };
  }
  io.schedule?.();
  io.stamp();
  return { kind: "append" };
}

export const DEADLINE_PREFIX = "[Deadline]";
/** The most commitments one drafting turn carries. */
export const DEADLINE_SHARED_MAX = 4;

/**
 * Give each dated commitment a drafting turn the day before it is due (10:00
 * Eastern; within the hour when that has passed). A dated open item used to
 * sit in the file and nothing acted on it: a compliance reply promised for a
 * Thursday was never sent, and an application due in three weeks needed a
 * signature first and got no nudge. The turn drafts the thing, which is what
 * the person needs, rather than reminding them it exists.
 *
 * One commitment gets one turn. The note pass names the same commitment in
 * new words each time it sees it, and a turn that has fired is no longer
 * "queued", so matching the words against the waiting jobs made 255 jobs for
 * 105 commitments (2026-12-15: one was drafted 14 times, and 19 of the 37
 * then waiting were repeats). A deadline is now known by its conversation and
 * its due date, which the harness writes, against every job that day whether
 * waiting, fired or cancelled. The words only decide whether a second
 * commitment due the same day is the same one again (skipped) or another
 * (it joins the waiting turn, or gets its own when that one has fired).
 */
export function scheduleDeadlines(
  crons: Pick<CronStore, "create" | "cancel" | "listByEventPrefix">,
  sessionKey: SessionKey,
  deadlines: Deadline[],
  nowMs = Date.now(),
): number {
  const known = crons.listByEventPrefix(sessionKey, DEADLINE_PREFIX).map((job) => ({
    job,
    due: deadlineDue(job.systemEvent),
    names: deadlineNames(job.systemEvent),
  }));
  let created = 0;
  for (const d of deadlines) {
    const [y, m, day] = d.due.split("-").map(Number) as [number, number, number];
    const dueMs = homeWallClockMs(y, m, day, 23, 59);
    if (dueMs <= nowMs) continue;
    const what = oneLine(d.what);
    const thatDay = known.filter((k) => k.due === d.due);
    if (thatDay.some((k) => k.names.some((n) => sameCommitment(n, what)))) continue;

    const waiting = thatDay.find((k) => k.job.status === "active");
    if (waiting) {
      // Another commitment due that day: the waiting turn drafts both.
      if (waiting.names.length >= DEADLINE_SHARED_MAX) {
        log.warn("maintainer", "deadline turn is full, commitment not added", {
          session: sessionKey,
          due: d.due,
        });
        continue;
      }
      const job = crons.create({
        sessionKey,
        systemEvent: withAnother(waiting.job.systemEvent, what, d.deliverable),
        schedule: waiting.job.schedule,
        harnessWritten: true,
      });
      crons.cancel(waiting.job.id);
      known.splice(known.indexOf(waiting), 1, {
        job,
        due: d.due,
        names: [...waiting.names, what],
      });
      created++;
      continue;
    }

    const dayBefore = homeWallClockMs(y, m, day, 10, 0) - 86_400_000;
    const atMs = dayBefore > nowMs ? dayBefore : nowMs + 60 * 60_000;
    const job = crons.create({
      sessionKey,
      systemEvent: [
        `${DEADLINE_PREFIX} ${what} — due ${d.due}.`,
        "",
        `Draft ${oneLine(d.deliverable) || "what this needs"} now and send it to them ready to use, with anything they must do themselves (a signature, a login, a payment) named in one line.`,
        "If the thread shows it is already done or no longer wanted, reply KEEP_QUIET.",
      ].join("\n"),
      schedule: { kind: "once", atMs },
      harnessWritten: true,
    });
    known.push({ job, due: d.due, names: [what] });
    created++;
  }
  if (created > 0)
    log.info("maintainer", "deadline turns scheduled", { session: sessionKey, created });
  return created;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const ALSO = "Also due that day: ";

/** The due date a deadline job was written with, from the line the harness wrote. */
export function deadlineDue(systemEvent: string): string | null {
  const first = systemEvent.split("\n", 1)[0] ?? "";
  return / — due (\d{4}-\d{2}-\d{2})\.$/.exec(first)?.[1] ?? null;
}

/** Every commitment a deadline job names: its own, and any that joined it. */
export function deadlineNames(systemEvent: string): string[] {
  const head = systemEvent.split("\n\n", 1)[0] ?? "";
  const out: string[] = [];
  for (const line of head.split("\n")) {
    if (line.startsWith(DEADLINE_PREFIX)) {
      out.push(line.slice(DEADLINE_PREFIX.length).split(" — due ")[0]?.trim() ?? "");
    } else if (line.startsWith(ALSO)) {
      out.push(line.slice(ALSO.length).split(" — draft ")[0]?.trim() ?? "");
    }
  }
  return out.filter(Boolean);
}

/** A waiting deadline turn's event with one more commitment in it. */
function withAnother(systemEvent: string, what: string, deliverable: string): string {
  const cut = systemEvent.indexOf("\n\n");
  const head = cut < 0 ? systemEvent : systemEvent.slice(0, cut);
  const rest = cut < 0 ? "" : systemEvent.slice(cut);
  return `${head}\n${ALSO}${what} — draft ${oneLine(deliverable) || "what it needs"} too.${rest}`;
}

/** Words that say nothing about which commitment a line is. */
const DEADLINE_FILLER = new Set(
  `the a an of to for and or in on at by with from is are be it its this that as before after then
when his her their our your my he she they them him if not no up out about into over than so do does
did has have had will would can could should may might just also still again new old one two day
days week next due date check reminder remind send text ask tell promised whether mon tue wed thu fri
sat sun monday tuesday wednesday thursday friday saturday sunday jan feb mar apr jun jul aug sep oct
nov dec january february march april june july august september october november december am pm
tonight today tomorrow morning`.split(/\s+/),
);

function commitmentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    // A year, a day of the month and a time are shared by unrelated commitments.
    if (w.length < 2 || DEADLINE_FILLER.has(w) || /^\d{1,4}(am|pm)?$/.test(w)) continue;
    out.add(w);
  }
  return out;
}

/**
 * Whether two lines due the same day in the same conversation name one
 * commitment: two words in common, or the one word a one-word name has.
 * Sharing a single word of several is not enough: two things for the same
 * person on the same day share their name. A miss is cheap, since the line
 * then joins the waiting turn; a false match would drop a commitment.
 *
 * Replayed over the 256 deadline jobs on record (2026-12-15): 106 turns where
 * there were 256, 143 skipped as repeats (the 26 thinnest matches read by eye
 * were all rewordings), and of the 7 same-day pairs kept apart, 6 were
 * different commitments.
 */
export function sameCommitment(a: string, b: string): boolean {
  const A = commitmentWords(a);
  const B = commitmentWords(b);
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared >= 2 || (shared === 1 && Math.min(A.size, B.size) === 1);
}

/**
 * Take superseded lines out of a body. Each `old` must match exactly one
 * bullet line (whitespace-insensitive, date prefix optional); anything that
 * matches none or several is left alone and reported, because removing the
 * wrong line is worse than leaving a stale one. Pure: the caller writes.
 */
export function removeSuperseded(
  body: string,
  items: Supersession[],
): { body: string; removed: string[]; matched: Supersession[]; unmatched: string[] } {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
  const lines = body.split("\n");
  const removed: string[] = [];
  const matched: Supersession[] = [];
  const unmatched: string[] = [];
  const drop = new Set<number>();
  for (const item of items) {
    const needle = norm(item.old.replace(/^-\s*/, ""));
    const hits = lines
      .map((l, i) => ({ l, i }))
      .filter(({ l, i }) => !drop.has(i) && /^\s*-\s/.test(l) && norm(l).includes(needle));
    if (hits.length !== 1) {
      unmatched.push(item.old);
      continue;
    }
    drop.add(hits[0]!.i);
    removed.push(hits[0]!.l);
    matched.push(item);
  }
  return { body: lines.filter((_, i) => !drop.has(i)).join("\n"), removed, matched, unmatched };
}

/**
 * Apply supersessions to a live file: re-read it, remove the matched lines,
 * archive them as superseded, write. Returns the replacement notes to append
 * through the normal path: every one, whether or not its old line was found.
 *
 * A correction whose old line matched nothing (reworded since, archived, or
 * quoted loosely by the model) still carries the newer fact. It used to be
 * dropped along with the line: 22 of 358 corrections in the 11 days to
 * 2026-12-05. Appended, it can sit beside the stale line until the next
 * consolidation, which is the lesser harm.
 */
export function applySupersessions(
  items: Supersession[],
  read: () => { path: string; body: string } | null,
  write: (body: string) => void,
  label: string,
): Array<{ section: string; note: string }> {
  if (items.length === 0) return [];
  const replacements = items.flatMap((i) =>
    i.replacement ? [{ section: i.section, note: i.replacement }] : [],
  );
  const current = read();
  if (!current) return replacements;
  const { body, removed, unmatched } = removeSuperseded(current.body, items);
  if (removed.length > 0) {
    archiveSupersededLines(current.path, current.body, removed);
    write(body);
  }
  log.info("maintainer", `${label} → superseded ${removed.length}`, {
    unmatched: unmatched.length,
  });
  if (unmatched.length > 0) {
    // The quoted lines are private, so only at debug.
    log.debug("maintainer", `${label} → old lines not found; their replacements are kept`, {
      old: unmatched.map((u) => u.slice(0, 80)),
    });
  }
  return replacements;
}

/**
 * Write a full rewrite without losing anything. The file is re-read right
 * before writing, notes the live turn appended during the model call are
 * merged in (reconcileRewrite), and whatever the rewrite drops from THAT
 * version goes to the archive first, so live and archive together hold
 * every observation the file held. A file that changed in any other way is
 * left alone. Returns the body written, or null when nothing was written.
 */
export function applyFullRewrite(
  snapshot: { path: string; body: string } | null,
  reread: () => { path: string; body: string } | null,
  rewrite: string,
  write: (body: string) => void,
  label: string,
): string | null {
  try {
    const latest = reread();
    if (snapshot && !latest) {
      // Deleted during the model call. A deliberate delete wins.
      log.info("maintainer", `${label} → rewrite skipped, the file was deleted during the pass`);
      return null;
    }
    let body = rewrite;
    if (latest) {
      const merged = reconcileRewrite(snapshot?.body ?? "", latest.body, rewrite);
      if (merged === null) {
        log.info("maintainer", `${label} → rewrite skipped, the file changed during the pass`);
        return null;
      }
      body = merged;
      archiveRewriteDrops(latest.path, latest.body, body);
    }
    write(body);
    return body;
  } catch (err) {
    log.warn("maintainer", `${label} → rewrite failed`, { err: (err as Error).message });
    return null;
  }
}

/** The model for the judgment pass (consolidation): its own knob, falling
 *  back to the append pass's model when unset. */
export function judgmentModel(cfg: Config["people_maintainer"]): string {
  return cfg.consolidation_model || cfg.model;
}

/**
 * Consolidate, then run the size gate, and run the gate only when the rules
 * are current. The archiver moves observations out of the prompt on the
 * understanding that a principle now carries what they taught. When a due
 * consolidation fails, that is not true: from 2026-10-23 every consolidation
 * of the operator's file timed out while the archiver kept moving 20+ newer
 * observations out, and a vet's name left another person's live file the
 * same way. A held sweep only delays the size gate; the next successful pass
 * releases it.
 */
export async function consolidateThenArchive(steps: {
  subject: string;
  due: boolean;
  consolidate: () => Promise<{ ok: boolean; reason?: string }>;
  archive: () => void;
}): Promise<"archived" | "held"> {
  if (steps.due) {
    let failure: string | null = null;
    try {
      const result = await steps.consolidate();
      if (!result.ok) failure = result.reason ?? "not ok";
    } catch (err) {
      failure = (err as Error).message;
    }
    if (failure !== null) {
      // Never fail maintenance over consolidation; the log is still correct.
      log.warn("persona-consolidate", "pass failed, archive held", {
        subject: steps.subject,
        reason: failure,
      });
      return "held";
    }
  }
  try {
    steps.archive();
  } catch (err) {
    log.warn("maintainer", "archive sweep failed", {
      subject: steps.subject,
      err: (err as Error).message,
    });
  }
  return "archived";
}

/** One maintainer model call, spend-accounted (subsystem "maintainer"). */
async function spawnMaintainerModel(
  model: string,
  systemPrompt: string,
  userPrompt: string,
  spend: { dataDir: string; sessionKey: string },
  timeoutMs = MAINTAINER_TIMEOUT_MS,
): Promise<string | null> {
  const r = await runModelOneShot({
    args: [
      "--model",
      model,
      "--permission-mode",
      "bypassPermissions",
      "--append-system-prompt",
      systemPrompt,
    ],
    input: userPrompt,
    timeoutMs,
  });
  recordSpend(spend.dataDir, {
    sessionKey: spend.sessionKey,
    subsystem: "maintainer",
    model: r.model ?? model,
    costUsd: r.costUsd,
    planTokens: r.planTokens,
    durMs: r.durationMs,
  });
  if (!r.ok) {
    log.warn("persona-maintainer", "model call failed", {
      session: spend.sessionKey,
      model,
      err: r.error ?? "unknown",
    });
    return null;
  }
  return r.text;
}

function currentHighWaterRowId(chatDb: ChatDb): number {
  const row = chatDb.query<{ m: number | null }>("SELECT MAX(ROWID) AS m FROM message").get();
  return row?.m ?? 0;
}

function shortHandle(h: string): string {
  return h.length > 16 ? h.slice(0, 16) : h;
}

function shortGuid(g: string): string {
  return g.slice(0, 12);
}

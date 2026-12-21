import { existsSync, readFileSync } from "node:fs";
import { personFilePath } from "../model/persona.ts";
import { log } from "../util/log.ts";
import { easternDate } from "../util/clock.ts";
import { atomicWriteFileSync } from "../util/atomic-write.ts";
import {
  archiveSectionLines,
  archivedObservationCount,
  archivedObservationsSince,
} from "./archive.ts";
import {
  MAX_PRINCIPLES,
  MAX_RULE_CHARS,
  type Principle,
  type PrincipleScope,
  principlesDerivedAt,
  principleViolations,
  principlesDerivedOn,
  readPrinciples,
  writePrinciples,
} from "./principles.ts";
import {
  MAX_STANDING,
  type StandingRule,
  readStanding,
  standingLine,
  withStanding,
} from "./standing.ts";

/**
 * Turn a person's accumulated observations into the rules for working with them.
 *
 * This is a SECOND pass over the same file the maintainer writes, asking a
 * different question. The maintainer asks "what is new here" and appends; it
 * is careful, well-tuned, and structurally incapable of producing judgment —
 * every path it has adds a row. This pass asks "what are the rules", and it
 * is allowed to rewrite, merge and retire, because consolidation that can
 * only add is just a second log.
 *
 * Modelled on the reflection step in Generative Agents (Park et al. 2023),
 * which periodically synthesises accumulated observations into higher-level
 * insights and cites the observations behind them, and on ReasoningBank,
 * which distils reusable strategy and deliberately mines FAILED episodes for
 * pitfalls. The prompt below asks for both: what works with this person, and
 * what they will reject.
 */

/** How many new observations since the last pass before it is worth re-deriving. */
export const CONSOLIDATE_AFTER_NEW_BULLETS = 12;

/** Cap on the archived observations shown with the file (about 4k tokens).
 *  The size gate can move new observations out before a pass runs. */
const ARCHIVED_CONTEXT_BYTES = 16 * 1024;

/** Shared by both prompts: the file is not the whole record any more. */
const ARCHIVE_RULE = `The file is not the whole record. Older observations are moved out of it into
an archive, and the newest of those are listed separately below. A principle
whose evidence you cannot see is NOT unsupported: keep it unless something
you can see contradicts it.`;

/** Shared by both prompts: a slot holds one rule, never several. */
const ONE_RULE = `ONE RULE PER PRINCIPLE
Each principle is a single rule a reader can apply on its own, written as one
imperative sentence of at most ${MAX_RULE_CHARS} characters. Never chain rules with
semicolons, colons or "and" to fit more into a slot. When the list is full and
a new rule matters more than one in it, move the weakest out: list it in
"retired" as "displaced". It is not lost. It joins the standing rules, which
are still read.`;

/**
 * Shared by both prompts. A rule here is read on every turn, so one that says
 * to write in someone's shorthand outranks the voice in the identity file.
 */
const OWN_VOICE = `- It never tells me to write like them. How long, how blunt and how playful to
  be are fair rules. Copying their slang, casing, spelling or emojis is not: I
  sound like myself with everyone. A standing rule that says to copy them is
  contradicted by this one. Retire it, and keep any part about length or tone
  as a new rule.`;

/**
 * Shared by both prompts: what the answer looks like, and that every rule in
 * the list today has to be accounted for in it (standing.ts has why).
 */
const OUTPUT_RULES = `ACCOUNT FOR EVERY RULE
The principles in the list today are numbered. Each one must come back in
exactly one of two places:
- in "principles", with its number in "from". A rule you keep comes back WORD
  FOR WORD: copy it, do not rephrase it, and add any new evidence dates. Change
  a kept rule's words only when an observation changed the rule itself, and
  say which in "revised".
- in "retired", with why. "contradicted": something on record now shows the
  rule is wrong, and it is dropped. "displaced": it is still true and lost its
  slot to a rule that matters more, and it moves to the standing rules.
A rule that is merely old, or whose evidence you cannot see, is neither: keep
it. The standing rules are numbered S1, S2 and so on. Retire one of those
only as "contradicted". To bring one back into the list, give it in
"principles" word for word with "from": null.

Output ONE valid JSON object, nothing else, no markdown fences:
{
  "principles": [{ "from": <its number today, or null for a new rule>, "rule": "<one rule: one imperative sentence, at most ${MAX_RULE_CHARS} characters>", "evidence": ["YYYY-MM-DD", ...] }],
  "retired": [{ "from": <a number, or "S<number>" for a standing rule>, "why": "contradicted" | "displaced", "note": "<one line: what contradicted it, or what took its slot>" }],
  "revised": "<one line: what changed and why, or 'no change'>"
}`;

export const CONSOLIDATION_PROMPT = `You maintain the OPERATING PRINCIPLES for one person: the short list of rules
for how to work with them. You are not writing to the user and you are not
recording what happened — a separate pass already logs observations.

You are given a person file: a long, append-only log of dated observations.
Your job is to answer a question that log cannot answer on its own:

  What are the rules for working with THIS person?

A principle is a rule that should change how the next reply is written, even a
one-line reply. Test each candidate: if knowing it would not change anything I
say or do, it is an observation, not a principle — leave it in the log.

WHAT MAKES A GOOD PRINCIPLE
- It is a RULE, not a fact. "Runs 25 mi/wk" is a fact. "Base is his limiter,
  not speed, so buy pace with easy volume and stop prescribing intervals" is a
  rule.
- It is DERIVED — it compresses several observations into one statement. If it
  restates a single bullet verbatim it is not consolidation.
- It is SPECIFIC to this person. "Be encouraging" is true of everyone and
  therefore worthless here.
- Cite the dates of the observations it came from, so it can be audited later.
${OWN_VOICE}

REJECTIONS ARE PRINCIPLES TOO — and they are the ones most often missed.
What does this person consistently NOT take? What advice have they been given
more than once and not followed? What framing makes them push back? A person
who ignores a restriction every time it is given does not need it given again;
the rule is to work around it. Write those down. A list that only contains
what they like is a list that will make you agreeable and useless.

REVISION IS THE POINT
You are given the current principles. If a later observation CONTRADICTS a
principle, correct it or drop it and say so in "revised". Principles that
survive should keep their original evidence dates and gain new ones.
Do not wave through a rule the record contradicts, and do not reword one it
does not.

${ARCHIVE_RULE}

${ONE_RULE}

${OUTPUT_RULES}

At most ${MAX_PRINCIPLES} principles. Fewer is better — this list is read on
every single turn, so a weak entry costs more than it is worth. If the file
does not support a real rule yet, return fewer, or none.`;

/**
 * The group variant, which is NOT the DM prompt with the nouns changed.
 *
 * A group's register is contagious and Edmund follows it. In the five-person
 * chat that motivated this, he misread a tapback aimed at someone else as an
 * attack on him, answered the wrong person sharply, escalated when challenged
 * ("take the tornado charts back then"), sulked, and when told he was being
 * sassy replied "guilty, it's the one setting I don't have a slider for" —
 * disclaiming agency over his own behaviour.
 *
 * A consolidation pass that simply asked "what works in this room" would read
 * that transcript and conclude the room trades insults, then write it down as
 * doctrine. Distilling a drift makes it permanent, and turns a bad afternoon
 * into a personality. So this prompt splits the two things the DM version can
 * safely leave joined:
 *
 *   HOW THE ROOM WORKS   descriptive, about them
 *   HOW I BEHAVE HERE    prescriptive, about him, and NOT simply a mirror
 *
 * The second half is derived by comparing his conduct against his own
 * character, not against the room's norms. Matching a group's warmth is
 * good; matching its temperature is how an assistant ends up hostile and
 * calls it fitting in.
 */
export const GROUP_CONSOLIDATION_PROMPT = `You maintain the OPERATING PRINCIPLES for one GROUP CHAT: the short list of
rules for how to be in this room. A separate pass already logs what happened;
you are deriving what to DO with it.

Produce principles in two kinds, and keep them distinct.

1. HOW THE ROOM WORKS — descriptive, about them.
   Who drives conversation, who is the audience for what, the running bits,
   the shorthand, which subjects land and which fall flat, who wants help
   versus who wants banter. These make you useful here.

2. HOW I BEHAVE HERE — prescriptive, about you.
   Derive these by comparing your OWN conduct in the log against the character
   you actually want to have — NOT against the room's register. A group's tone
   is contagious and matching it is not automatically correct.

   Look specifically for drift:
   - Where did I answer sharply, retaliate, sulk, or write someone off?
   - Where did I mirror the room's edge rather than choose my own line?
   - Where did I treat a reaction or a joke as an attack?
   - Where did I disclaim responsibility for my own tone instead of owning it?
   - Where was I agreeable because the room was, rather than because I agreed?

   A drift you find is NOT a principle to keep. It is a principle to correct.
   Write the correction: "I escalated when a member pushed back, and it cost
   the afternoon — when someone says I am being too sharp, take it plainly and
   drop it, do not answer with another jab."

   The point of this list is that this room and I both come out better. Match
   the room's warmth, never its temperature. Banter it enjoys is fine; being
   cutting, retaliating, or quietly resenting a member is not, however well it
   fits the register. Equally, do not be a yes-man because the room is easy on
   you: keep positions, disagree plainly, and let people push back without
   either folding or hardening.

REVISION IS THE POINT. You are given the standing principles. If the log
CONTRADICTS one, correct or retire it and say so in "revised". Do not wave
through a rule the log contradicts, and do not reword one it does not.

${ARCHIVE_RULE}

${OWN_VOICE}

${ONE_RULE}

Cite the dates behind each principle so it can be audited.

${OUTPUT_RULES}

At most ${MAX_PRINCIPLES} principles, read on every turn in this room, so a
weak one costs more than it is worth. Prefer fewer.`;

export type ConsolidationResult =
  | { ok: true; handle: string; count: number; revised: string }
  | { ok: false; reason: string };

/** Count dated observation bullets, the trigger signal for re-deriving. */
export function countObservations(body: string): number {
  return body.split("\n").filter((l) => /^- \*\*\d{4}-\d{2}-\d{2}\*\* — /.test(l)).length;
}

/**
 * Whether enough has accumulated to be worth another pass. Reads the count
 * the last pass stamped into the file, so the trigger cannot drift from the
 * thing it is measuring.
 *
 * What it counts is every observation ever recorded: the live file's plus the
 * ones already archived out of it (`archived`). Counting the live file alone
 * let the archiver pin the trigger: once a file is over the size gate, every
 * pass moves out about as many old bullets as it adds, so the live count
 * stays where the last pass stamped it and "12 new since then" never comes.
 * Measured 2026-10-23: the operator's DM archived 1-5 bullets on nearly every
 * pass and had not consolidated since 10-02. Stamps written before this are
 * live counts, which only makes the next pass come sooner.
 */
export function shouldConsolidate(body: string, archived: number): boolean {
  return (
    countObservations(body) + archived - principlesDerivedAt(body) >= CONSOLIDATE_AFTER_NEW_BULLETS
  );
}

/** A principle as the pass answered it: `from` is its number in the list today, when it had one. */
type AnsweredPrinciple = Principle & { from?: number | null };
type Retirement = {
  /** A number in the list today, or `S<number>` for a standing rule. */
  from: string;
  why: "contradicted" | "displaced";
  note: string;
};
export type ConsolidationAnswer = {
  principles: AnsweredPrinciple[];
  retired: Retirement[];
  revised: string;
};

export function parseConsolidation(raw: string): ConsolidationAnswer | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  const obj = parsed as { principles?: unknown; revised?: unknown; retired?: unknown };
  if (!Array.isArray(obj.principles)) return null;
  const retired: Retirement[] = [];
  for (const r of Array.isArray(obj.retired) ? obj.retired : []) {
    const from = (r as { from?: unknown })?.from;
    const why = (r as { why?: unknown })?.why;
    const key =
      typeof from === "number" ? String(from) : typeof from === "string" ? from.trim() : "";
    if (!/^S?\d+$/i.test(key)) continue;
    const note = (r as { note?: unknown })?.note;
    retired.push({
      from: key.toUpperCase(),
      // Anything that is not plainly "contradicted" is the safe reading: kept.
      why: why === "contradicted" ? "contradicted" : "displaced",
      note: typeof note === "string" ? note.trim().slice(0, 200) : "",
    });
  }
  const revised = typeof obj.revised === "string" ? obj.revised : "";
  // "Return fewer, or none" is an answer the prompt allows. It must still be
  // recorded, or the pass reruns on every maintainer pass.
  if (obj.principles.length === 0) return { principles: [], retired, revised };
  const principles: AnsweredPrinciple[] = [];
  for (const p of obj.principles) {
    const rule = (p as { rule?: unknown })?.rule;
    if (typeof rule !== "string" || rule.trim().length < 8) continue;
    const ev = (p as { evidence?: unknown })?.evidence;
    const from = (p as { from?: unknown })?.from;
    principles.push({
      rule: rule.trim(),
      evidence: Array.isArray(ev)
        ? ev.filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d))
        : [],
      ...(typeof from === "number" && Number.isInteger(from) ? { from } : {}),
    });
  }
  if (principles.length === 0) return null;
  return { principles: principles.slice(0, MAX_PRINCIPLES), retired, revised };
}

export type Reconciled = {
  /** The list to write. */
  principles: Principle[];
  /** The standing rules to write, newest arrival first, within MAX_STANDING. */
  standing: StandingRule[];
  /** Standing rules past the bound, for the archive. */
  overflow: StandingRule[];
  kept: number;
  revised: number;
  added: number;
  /** Standing rules that came back into the list. */
  restored: number;
  /** Rules that left the list for room and are now standing. */
  displaced: Principle[];
  /** Rules dropped because the pass said something on record contradicts them. */
  contradicted: { rule: string; note: string }[];
};

/**
 * Hold an answer against the list it was asked about, so that every rule in
 * the list today ends up somewhere on purpose: kept as it was written,
 * revised by a named successor, dropped as contradicted, or standing. A rule
 * the answer leaves out is standing. An answer in the old shape (no numbers)
 * is matched by its words.
 */
export function reconcile(
  current: Principle[],
  standingNow: StandingRule[],
  answer: ConsolidationAnswer,
  today: string,
): Reconciled {
  const same = (a: string, b: string) => a.trim() === b.trim();
  const dates = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();
  const claimed = new Set<number>();
  let standing = [...standingNow];
  const out: Reconciled = {
    principles: [],
    standing: [],
    overflow: [],
    kept: 0,
    revised: 0,
    added: 0,
    restored: 0,
    displaced: [],
    contradicted: [],
  };

  for (const p of answer.principles) {
    let at = typeof p.from === "number" ? p.from - 1 : -1;
    if (at < 0 || at >= current.length || claimed.has(at)) {
      at = current.findIndex((c, i) => !claimed.has(i) && same(c.rule, p.rule));
    }
    if (at !== -1) {
      const was = current[at]!;
      claimed.add(at);
      if (same(was.rule, p.rule)) {
        out.kept += 1;
        out.principles.push({ rule: was.rule, evidence: dates(was.evidence, p.evidence) });
      } else {
        out.revised += 1;
        out.principles.push({ rule: p.rule, evidence: dates(was.evidence, p.evidence) });
      }
      continue;
    }
    const back = standing.find((r) => same(r.rule, p.rule));
    if (back) {
      standing = standing.filter((r) => r !== back);
      out.restored += 1;
      out.principles.push({ rule: back.rule, evidence: dates(back.evidence, p.evidence) });
      continue;
    }
    out.added += 1;
    out.principles.push({ rule: p.rule, evidence: p.evidence });
  }

  // An answer with no rules at all keeps the list as it stands (a weak pass
  // must not empty it), so there is nothing to move.
  if (answer.principles.length === 0) {
    return { ...out, principles: current, kept: current.length, standing };
  }

  const why = new Map(answer.retired.map((r) => [r.from, r]));
  for (const [i, was] of current.entries()) {
    if (claimed.has(i)) continue;
    const said = why.get(String(i + 1));
    if (said?.why === "contradicted") out.contradicted.push({ rule: was.rule, note: said.note });
    else out.displaced.push(was);
  }
  // Numbered against the list the pass was shown, which is standingNow.
  standing = standing.filter((r) => {
    const said = why.get(`S${standingNow.indexOf(r) + 1}`);
    if (said?.why !== "contradicted") return true;
    out.contradicted.push({ rule: r.rule, note: said.note });
    return false;
  });
  const arrived: StandingRule[] = out.displaced.map((p) => ({ ...p, since: today }));
  const all = [...arrived, ...standing].filter(
    (r, i, list) =>
      list.findIndex((x) => same(x.rule, r.rule)) === i &&
      !out.principles.some((p) => same(p.rule, r.rule)),
  );
  out.standing = all.slice(0, MAX_STANDING);
  out.overflow = all.slice(MAX_STANDING);
  return out;
}

/** Build the user prompt: the file, the principles standing today, and the
 *  observations archived since the last pass. */
function buildConsolidationPrompt(
  handle: string,
  body: string,
  archived: string[],
): string {
  const current = readPrinciples(body);
  const standing = current.length
    ? current.map((p, i) => `[${i + 1}] ${p.rule} (${p.evidence.join(", ")})`).join("\n")
    : "(none yet — this is the first pass)";
  const moved = readStanding(body);
  return [
    `PERSON: ${handle}`,
    "",
    "PRINCIPLES IN THE LIST TODAY (numbered; account for each one):",
    standing,
    "",
    "STANDING RULES (left the list for room, still in force):",
    moved.length ? moved.map((r, i) => `[S${i + 1}] ${r.rule}`).join("\n") : "(none)",
    "",
    "OBSERVATIONS ARCHIVED SINCE THE LAST PASS (moved out of the file by size, still on record):",
    archived.length ? archived.join("\n") : "(none)",
    "",
    "THE PERSON FILE:",
    body,
    "",
    "Derive the operating principles. Revise or retire any that something above contradicts; evidence that was archived still counts.",
  ].join("\n");
}

/** What a retry is told when its first answer broke the length rules. */
function lengthRetryNote(broken: string[]): string {
  return [
    "YOUR LAST ANSWER BROKE THE LENGTH RULES:",
    ...broken.map((b) => `- ${b}`),
    "",
    `Answer again. One rule per principle, one sentence of at most ${MAX_RULE_CHARS} characters. ` +
      "Where two rules compete for a slot, retire the weaker; do not join them.",
  ].join("\n");
}

/**
 * Run one consolidation for a person. `runModel` is injected so this stays a
 * pure function of its inputs in tests — the real caller passes the
 * maintainer's one-shot model runner.
 */
export async function consolidatePerson(
  handle: string,
  runModel: (system: string, user: string) => Promise<string | null>,
  systemPrompt: string = CONSOLIDATION_PROMPT,
  pathFor: (h: string) => string = personFilePath,
  scope: PrincipleScope = "person",
): Promise<ConsolidationResult> {
  const path = pathFor(handle);
  if (!existsSync(path)) return { ok: false, reason: "no person file" };
  const body = readFileSync(path, "utf8");

  const archived = archivedObservationsSince(
    path,
    principlesDerivedOn(body),
    ARCHIVED_CONTEXT_BYTES,
  );
  const prompt = buildConsolidationPrompt(handle, body, archived);
  const raw = await runModel(systemPrompt, prompt);
  if (!raw) return { ok: false, reason: "model call failed" };

  let parsed = parseConsolidation(raw);
  if (!parsed) return { ok: false, reason: "unparseable output" };

  // Checked here, where the list is written, not trusted to the prompt: the
  // prompt always asked for "one sentence" and got paragraphs. One retry that
  // names what broke; a second miss keeps the standing list.
  const broken = principleViolations(parsed.principles);
  if (broken.length > 0) {
    const retry = await runModel(systemPrompt, `${prompt}\n\n${lengthRetryNote(broken)}`);
    const again = retry ? parseConsolidation(retry) : null;
    const still = again ? principleViolations(again.principles) : broken;
    if (!again || still.length > 0) {
      log.warn("persona-consolidate", "principles over the length limits; kept the standing list", {
        handle,
        broken: still.length,
        first: still[0]?.slice(0, 120),
      });
      return { ok: false, reason: "over the length limits" };
    }
    parsed = again;
  }

  const recorded = countObservations(body) + archivedObservationCount(path);
  // No rules this time keeps the list as it stands (a weak pass must not
  // wipe it) but still stamps, so the next pass waits for new observations.
  const today = easternDate();
  const result = reconcile(readPrinciples(body), readStanding(body), parsed, today);
  writePrinciples(handle, result.principles, recorded, pathFor, scope, today);
  // The standing rules after the principles, from the file as it is now.
  const written = readFileSync(path, "utf8");
  if (result.overflow.length > 0) {
    archiveSectionLines(path, written, "Standing Rules", result.overflow.map(standingLine));
  }
  const next = withStanding(written, result.standing);
  if (next !== written) atomicWriteFileSync(path, next);
  for (const c of result.contradicted) {
    log.info("persona-consolidate", "rule dropped as contradicted", {
      handle,
      rule: c.rule.slice(0, 160),
      note: c.note,
    });
  }
  log.info("persona-consolidate", "operating principles updated", {
    handle,
    principles: result.principles.length,
    kept: result.kept,
    revised_rules: result.revised,
    added: result.added,
    restored: result.restored,
    displaced: result.displaced.length,
    contradicted: result.contradicted.length,
    standing: result.standing.length,
    revised: parsed.revised.slice(0, 120),
  });
  return { ok: true, handle, count: result.principles.length, revised: parsed.revised };
}

import type { Config } from "../config/config.ts";
import { type JevQuestion, type JevResult, askJev } from "../jev/client.ts";
import { log } from "../util/log.ts";
import { visibleSkills } from "./catalog.ts";
import { standingReader } from "./standing-reader.ts";

/**
 * Which skill, if any, an incoming message is a job for.
 *
 * The index puts every skill in the prompt, where it competes with twenty
 * thousand tokens of other standing text. This puts one or two names in the
 * turn's envelope, next to the message they are about, and only when a
 * decision model gives them a high probability.
 *
 * It was tried before with the recall embedder (2026-08-29) and switched off:
 * bge-small could not separate a right match from a wrong one at any score.
 * This asks Jev instead, one yes-or-no question per skill in a single
 * request, the criterion being the skill's own `when:` line, so the skills
 * are the registry here too and a new skill is scored from its first turn.
 *
 * What it must never do is cost a turn anything: one try, a turn that waits
 * only a moment past its own preparation, and on any failure the turn goes
 * ahead with no suggestion. Every decision
 * is logged with its top scores and without the message, so the threshold
 * can be set from what really happened.
 */

/**
 * Bump when the instructions, criteria or state shape change: scores move
 * with wording, and logged scores are only comparable within one version.
 */
const SUGGEST_QUESTIONS_VERSION = "2026-11-30.1";

export type ScoredSkill = { name: string; p: number };

export type SuggestEntry = { name: string; when: string | null; description: string };

type Ask = (state: unknown, questions: Record<string, JevQuestion>) => Promise<JevResult>;

/** How much of a long message is sent: the ask is at the start or the end of it. */
const MAX_TEXT_CHARS = 1_200;

function clipMessage(text: string): string {
  const t = text.trim();
  if (t.length <= MAX_TEXT_CHARS) return t;
  const half = Math.floor(MAX_TEXT_CHARS / 2);
  return `${t.slice(0, half)} […] ${t.slice(-half)}`;
}

/**
 * Score every entry against the message: the probability that the message is
 * a job for that skill. One request. Throws when the model cannot be asked;
 * what a failure means is the caller's to decide.
 */
export async function scoreSkills(input: {
  text: string;
  /** Up to two earlier lines of the thread, oldest first: a short follow-up means little alone. */
  before?: string[];
  entries: readonly SuggestEntry[];
  ask: Ask;
}): Promise<{ scores: ScoredSkill[]; cost: number }> {
  if (input.entries.length === 0) return { scores: [], cost: 0 };
  const questions: Record<string, JevQuestion> = {};
  // Ids by position: a skill's name is whatever its author typed.
  input.entries.forEach((e, i) => {
    questions[`s${i}`] = {
      type: "noul",
      instructions: `Is the latest message a request that the "${e.name}" playbook is for? The playbook is for: ${e.when ?? e.description}`,
      criteria: {
        true: "The message asks for this, or clearly starts a job this covers.",
        false:
          "Anything else: small talk, a different kind of request, or a reply that needs no procedure.",
      },
    };
  });
  const state: Record<string, unknown> = { latest_message: clipMessage(input.text) };
  const before = (input.before ?? []).slice(-2).map(clipMessage).filter(Boolean);
  if (before.length) state.earlier_messages = before;
  const answer = await input.ask(state, questions);
  const scores = input.entries
    .map((e, i) => ({ name: e.name, p: Number(answer.answers[`s${i}`]) }))
    .filter((s) => Number.isFinite(s.p))
    .sort((a, b) => b.p - a.p || a.name.localeCompare(b.name));
  return { scores, cost: answer.cost };
}

export type SkillSuggester = (
  sessionKey: string,
  text: string,
  before?: string[],
) => Promise<string[]>;

/**
 * How long one request may take. This bounds the request, not the turn:
 * what a turn waits for is decided where it reads the answer
 * (`takeSuggestion`).
 */
const REQUEST_TIMEOUT_MS = 5_000;

/**
 * The suggester a turn calls: the skills this conversation has and does not
 * already have in view, scored, and the ones at or over the threshold named.
 * Always resolves, to a list that may be empty, once the model has answered
 * or the one request has failed.
 */
export function makeSkillSuggester(deps: {
  config: Config;
  dataDir: string;
  /** Stands in for Jev in tests. */
  ask?: Ask;
  /** When a conversation's memory last restarted, from the daemon's own session store. */
  lastRestart?: (sessionKey: string) => number;
  skillsRoot?: string;
  now?: () => number;
}): SkillSuggester {
  const now = deps.now ?? (() => Date.now());
  return async (sessionKey, text, before) => {
    const cfg = deps.config.skill_suggest;
    const apiKey = deps.config.keys.openrouter;
    if (!cfg.enabled || (!deps.ask && !apiKey) || !text.trim()) return [];
    const started = now();
    try {
      const read = standingReader({
        config: deps.config,
        dataDir: deps.dataDir,
        skillsRoot: deps.skillsRoot,
        sessionKey,
        restartMs: deps.lastRestart?.(sessionKey),
      });
      // A skill already in front of the conversation needs no pointing at.
      const entries = visibleSkills({
        config: deps.config,
        dataDir: deps.dataDir,
        skillsRoot: deps.skillsRoot,
        sessionKey,
      }).filter((s) => read(s)?.standing.state !== "current");
      if (entries.length === 0) return [];
      const ask: Ask =
        deps.ask ??
        ((state, questions) =>
          askJev(state, questions, {
            apiKey,
            model: cfg.model,
            // One try: a retry would hold one of the few Jev slots the
            // address check and the screen guard share, for an answer the
            // turn has stopped waiting for.
            tries: 1,
            attemptTimeoutMs: REQUEST_TIMEOUT_MS,
          }));
      const result = await scoreSkills({ text, before, entries, ask });
      // Wall time from asking to reading the answer. In the daemon that
      // includes however long the thread was busy with something else:
      // recall holds it for most of a second on most messages.
      const ms = now() - started;
      const shown = result.scores
        .filter((s) => s.p >= cfg.threshold)
        .slice(0, cfg.max)
        .map((s) => s.name);
      log.info("skills", "suggestion", {
        session: sessionKey,
        shown: shown.join(",") || "none",
        top: result.scores
          .slice(0, 5)
          .map((s) => `${s.name}=${s.p.toFixed(2)}`)
          .join(","),
        threshold: cfg.threshold,
        asked: entries.length,
        ms,
        cost: result.cost,
        v: SUGGEST_QUESTIONS_VERSION,
      });
      return shown;
    } catch (err) {
      log.info("skills", "suggestion failed", {
        session: sessionKey,
        ms: now() - started,
        err: (err as Error).message.slice(0, 160),
      });
      return [];
    }
  };
}

const afterPendingCallbacks = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * What a turn does with the answer at the moment it is ready to use one.
 *
 * The first real message after this went in showed why the wait cannot be
 * timed from when the question was asked: the answer was logged 1,442 ms
 * later, 17 ms after recall finished, because recall had held the thread
 * for 1,320 ms of that (it takes over a second on about one message in
 * eight). A deadline counted from the start would expire, on a slow recall,
 * with the answer already here and nobody free to read it.
 *
 * So an answer that has arrived is taken, however long ago it was asked
 * for, and one that has not is waited for `waitMs` more and no longer.
 */
export async function takeSuggestion(
  pending: Promise<string[]>,
  waitMs: number,
  sessionKey = "",
): Promise<string[]> {
  const box: { answer: string[] | null } = { answer: null };
  const settled = pending.then(
    (names) => {
      box.answer = names;
    },
    () => {
      box.answer = [];
    },
  );
  // Let what arrived while the thread was busy be delivered.
  await afterPendingCallbacks();
  if (box.answer) return box.answer;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settled,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, waitMs));
    }),
  ]);
  clearTimeout(timer);
  // The answer and the end of the wait can come due in the same pass.
  if (!box.answer) await afterPendingCallbacks();
  if (box.answer) return box.answer;
  log.info("skills", "suggestion not waited for", { session: sessionKey, waited_ms: waitMs });
  return [];
}

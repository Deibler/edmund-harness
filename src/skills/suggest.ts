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
 * What it must never do is cost a turn anything: one try, a short deadline,
 * and on any failure the turn goes ahead with no suggestion. Every decision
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
 * The suggester a turn calls: the skills this conversation has and does not
 * already have in view, scored, and the ones at or over the threshold named.
 * Always resolves, within the deadline, to a list that may be empty.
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
    let timer: ReturnType<typeof setTimeout> | undefined;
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
            // One try, no longer than the turn will wait: a retry would hold
            // one of the few Jev slots the address check and the screen
            // guard share, for an answer nobody is waiting for any more.
            tries: 1,
            attemptTimeoutMs: cfg.deadline_ms,
          }));
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), cfg.deadline_ms);
      });
      const scoring = scoreSkills({ text, before, entries, ask });
      // Past the deadline nobody reads the answer; its failure is nobody's either.
      scoring.catch(() => {});
      const result = await Promise.race([scoring, late]);
      const ms = now() - started;
      if (!result) {
        log.info("skills", "suggestion late", { session: sessionKey, ms, asked: entries.length });
        return [];
      }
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
    } finally {
      clearTimeout(timer);
    }
  };
}

import { z } from "zod";

/** Skills: which are kept, offered, published and installed. */
export const skills = {
  /**
   * The skill curator — a slow background pass that looks across ALL
   * conversations for a job that keeps recurring in unrelated rooms, and
   * writes a "curated" skill for it.
   *
   * Every number here exists to keep it quiet. Producing nothing is the
   * normal outcome; a catalogue full of mediocre auto-written skills is
   * worse than a small one, because the model reads it to decide what it
   * can do.
   */
  skill_curator: z
    .object({
      enabled: z.boolean().default(true),
      /** Curation is judgment, not extraction — the same distinction that
       *  made the persona consolidator want a better model than the append
       *  pass. Deciding a pattern is real and writing a procedure a stranger
       *  can follow is the expensive half. */
      model: z.string().default("claude-sonnet-5"),
      /** Hours between passes. Daily: patterns emerge over weeks, and a
       *  faster clock only buys more chances to write something marginal. */
      min_interval_hours: z.number().int().positive().default(24),
      /** How far back each pass looks for asks. */
      lookback_days: z.number().int().positive().default(14),
      /** Ceiling on curated skills in the catalogue at once. Reaching it
       *  stops the pass entirely rather than evicting anything — deciding
       *  which auto-written skill to delete is a judgment nobody asked
       *  this pass to make. */
      max_curated_skills: z.number().int().positive().default(12),
      /** A curated skill nobody has read in this many days is retired. The
       *  curator only ever adds; without this the catalogue is a ratchet. */
      retire_unused_after_days: z.number().int().positive().default(30),
      /** Reads before a curated skill is worth spending a review call on. */
      review_after_reads: z.number().int().positive().default(3),
      /** Minimum gap between reviews of the same skill. */
      review_interval_days: z.number().int().positive().default(14),
    })
    .prefault({}),
  /**
   * Skill suggestions: a decision model reads each incoming message against
   * the skills the conversation has, and a skill it gives a high enough
   * probability is named in that turn's envelope (src/skills/suggest.ts).
   * Off unless turned on, because it sends the text of every incoming
   * message to the model's provider (OpenRouter, with [keys].openrouter).
   */
  skill_suggest: z
    .object({
      enabled: z.boolean().default(false),
      model: z.string().default("typesafe/jev-1.13"),
      /** A skill is named when its probability is at least this. */
      threshold: z.number().min(0).max(1).default(0.9),
      /** At most this many skills are named in one turn. */
      max: z.number().int().min(1).max(3).default(2),
    })
    .prefault({}),
  /**
   * Published skills — a person offering their own authored skill to
   * everyone else who talks to Edmund.
   */
  public_skills: z
    .object({
      enabled: z.boolean().default(true),
      /** Where per-conversation consent is persisted (relative to data_dir).
       *  Separate from installed-skills.json: consent is about readers, the
       *  install db is about skills, and one is rewritten far more often. */
      consent_db: z.string().default("skill-consent.json"),
    })
    .prefault({}),
  /**
   * Skill marketplace — self-extending skills installed from a curated
   * registry. Shipped, marketplace and self-authored skills live in
   * `./skills/<name>/SKILL.md`; curator output lives in the gitignored
   * `./skills/curated/<name>/SKILL.md`. Both are picked up by the progressive
   * `list_skills`/`read_skill` loader automatically;
   * the marketplace adds a search/install path on top of that.
   *
   * Source allowlist is enforced: an install from anything outside
   * `allowed_sources` is rejected. Each source is `owner/repo` on GitHub
   * — the registry fetches `marketplace.json` from the default branch.
   *
   * First use of any installed skill that ships executable content
   * (scripts/, shebangs) requires explicit operator approval via the
   * `edmund skills approve <name>` CLI.
   */
  skills_marketplace: z
    .object({
      enabled: z.boolean().default(true),
      /** Allowlisted "owner/repo" sources. Add your own org to publish. */
      allowed_sources: z
        .array(z.string())
        .default(["anthropics/skills", "edmund-harness/edmund-skills"]),
      /** Where installed skill state is persisted (relative to data_dir). */
      installed_db: z.string().default("installed-skills.json"),
      /** Require operator approval before first use of any skill that
       *  ships scripts/ or executable content. Strongly recommended. */
      require_approval_for_scripts: z.boolean().default(true),
      /** HTTP timeout for registry + skill fetches. */
      fetch_timeout_seconds: z.number().int().positive().default(20),
    })
    .prefault({}),
};

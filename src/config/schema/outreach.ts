import { z } from "zod";

/** What Edmund does without being asked: writing first, keeping notes, making pages, telling what is new. */
export const outreach = {
  /**
   * Brown-nose mode — proactive, ghost-driven outreach. A "ghost"
   * observer (model set by `ghost_model` below) decides if/when to wake
   * the main model unprompted with a brief recommending an action. The
   * main model has final veto and can return KEEP_QUIET if context has
   * shifted by fire time.
   *
   * Architecture, behavior, and tuning live in docs/design/brownnose-plan.md.
   * This config block is the global defaults; per-session overrides
   * (active hours, enabled/disabled, focus suggestions) live in the
   * state.db `brown_nose_prefs` table, set via the `set_brown_nose`
   * MCP tool or the `edmund` CLI.
   */
  brown_nose: z
    .object({
      /** Master switch. False = ghost never runs anywhere. */
      enabled: z.boolean().default(true),
      /** Intensity 1-10. One knob that scales cooldown, weekly cap,
       *  sweep cadence, and ghost eagerness together. See the
       *  intensity table in docs/design/brownnose-plan.md. */
      intensity: z.number().int().min(1).max(10).default(5),
      /** DMs auto-enroll on first boot. */
      dms_enabled_by_default: z.boolean().default(true),
      /** Groups stay opt-in. To enable a specific group, use the
       *  `set_brown_nose` tool inside that chat. */
      groups_enabled_by_default: z.boolean().default(false),
      /** Model id for the ghost (live value in config.toml). The
       *  proactive-decision call ("real hook? right moment?") is where a
       *  misfire costs most, so it gets sharp judgment — but note ~95%
       *  of ticks return "no", so a cheaper model or pre-screen is the
       *  first lever if proactive spend bites. Bounded by
       *  max_ghost_ticks_per_day + intensity. */
      ghost_model: z.string().default("claude-opus-4-8"),
      /** Cheap triage pass before the full ghost deliberation: the fast
       *  model reads the same context and must say "plausibly yes" for the
       *  expensive tick to run (95.5% of full ticks said "no" in
       *  production). Fails open — a broken pre-screen never mutes the
       *  ghost. Bypassed by CLI --force. */
      prescreen_enabled: z.boolean().default(true),
      prescreen_model: z.string().default("claude-haiku-4-5-20251001"),
      /** Default timezone for newly-enrolled sessions. IANA name. */
      default_timezone: z.string().default("America/New_York"),
      /** Hard ceiling on ghost model ticks per session per day; defense
       *  against runaway loops. Independent of intensity. Enforced by the
       *  observer via the spend ledger's per-day tick count. */
      max_ghost_ticks_per_day: z.number().int().positive().default(20),
      /** Global concurrency cap: at most this many proactive_opportunity
       *  fires can be in-flight across ALL sessions at once. Cron rows
       *  that hit the cap defer with `fire_defer_*` jitter. */
      max_concurrent_fires: z.number().int().positive().default(3),
      /** Anti-clustering: when the ghost picks fireAtMs, it adds a
       *  uniform-random offset in this window. Prevents many sessions
       *  from all firing at the same "obvious" time. */
      schedule_jitter_min_minutes: z.number().int().nonnegative().default(0),
      schedule_jitter_max_minutes: z.number().int().positive().default(35),
      /** When the concurrency cap is hit at fire time, the cron row's
       *  fireAtMs is bumped by a random offset in this window. */
      fire_defer_min_minutes: z.number().int().positive().default(5),
      fire_defer_max_minutes: z.number().int().positive().default(15),
      /** Floor on time between any two fires (even when cap isn't full).
       *  Forces a global stagger. */
      min_seconds_between_fires: z.number().int().positive().default(90),
    })
    .prefault({}),
  /**
   * Persona-file maintainer — background pass that keeps
   * `persona/people/<handle>.md` (DMs) and `persona/groups/<slug>.md`
   * (groups) current. Triggered post-reply with a 60-120s deferred timer
   * and a per-session min-interval floor. Decoupled from the brown-nose
   * ghost: turning proactive outreach off does NOT mute memory hygiene.
   */
  people_maintainer: z
    .object({
      enabled: z.boolean().default(true),
      /** Schema default is the cheap tier — durable-fact extraction
       *  doesn't need more. NOTE: config.toml currently overrides this
       *  upward (deliberate? it runs per active session every
       *  min_interval_minutes, so the delta compounds). */
      model: z.string().default("claude-haiku-4-5"),
      /** Model for consolidation, the pass that turns observations into the
       *  operating principles read on every turn. That is judgment, not
       *  extraction: the first principles that worked were derived by Opus.
       *  Empty = the same model as the append pass. */
      consolidation_model: z.string().default(""),
      /** Per-session min interval. Bursty back-and-forth replies
       *  collapse to one maintenance run per this window. */
      min_interval_minutes: z.number().int().positive().default(15),
      /** Recent chat.db messages to feed the maintainer per run. */
      recent_messages: z.number().int().positive().default(30),
      /** When true: log proposed updates but don't write to disk.
       *  Useful for the first few days while tuning the prompt. */
      dry_run: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * Ideations (src/ideation/): when one person keeps coming back to the same
   * interest, Edmund builds them an interactive page about it in the
   * background and tells them in the chat. The ideator reads the last 30 days
   * once the conversation has settled; code checks the interest really
   * recurs (their own messages on 3+ separate days), skips sensitive topics,
   * and holds each person to one build a week and everyone to the budget.
   */
  ideation: z
    .object({
      enabled: z.boolean().default(false),
      /** Only these people (handles, as in contacts). ["*"] = everyone in a
       *  one-to-one iMessage chat who isn't a guest. Empty = nobody. */
      people: z.array(z.string()).default([]),
      /** The model that reads the conversation and picks what to build. */
      model: z.string().default("claude-sonnet-5-5"),
      /** All ideation spend in a rolling 7 days, every person together. */
      weekly_budget_usd: z.number().positive().default(25),
    })
    .prefault({}),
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
  /**
   * Announcements — telling people about a new capability, inside a
   * conversation they were already having.
   *
   * Nothing here sends a message. When an eligible person writes in, a short
   * block is added to that turn and the model may work it in if there is a
   * natural opening; if there isn't, nothing is said. What this config
   * governs is WHO gets the chance and HOW OFTEN.
   *
   * The engagement floor was set from the measured distribution, not picked.
   * Over the 30 days to 2026-08-29, of 29 people who wrote in: 7 were active
   * on >=20 days, 11 on >=12 days, and 11 on <=3 days. Twelve leaves clear
   * air on both sides and excludes the once-a-fortnight texter outright,
   * which is the case this must never get wrong — an unprompted pitch to
   * someone who barely texts reads as spam and cannot be taken back.
   *
   * Groups are never eligible: a group reaches whoever is in it, including
   * people who did not individually clear the bar.
   */
  announcements: z
    .object({
      enabled: z.boolean().default(true),
      /** Trailing window the engagement measure looks at. */
      window_days: z.number().int().positive().default(30),
      /** Distinct days the person must have written in, within that window.
       *  Distinct DAYS, not messages: forty messages in one afternoon is one
       *  conversation, not a habit. */
      min_active_days: z.number().int().positive().default(12),
      /** How long they must have been talking to Edmund at all, so a burst of
       *  new activity cannot qualify someone in their first week. */
      min_tenure_days: z.number().int().nonnegative().default(21),
      /** Minimum gap between one person hearing about ANY two capabilities. */
      cooldown_days: z.number().int().positive().default(14),
      /** Gap before the same announcement may be offered to the same chat
       *  again after the model passed on it. */
      reoffer_cooldown_days: z.number().int().positive().default(2),
      /** Chances the model gets before the pairing is retired unmentioned. A
       *  natural opening that has not appeared in this many conversations is
       *  not going to, and continuing is nagging. */
      max_offers: z.number().int().positive().default(3),
    })
    .prefault({}),
  /**
   * Eval loop v1 (Phase 5): weekly judged sample of real outbound
   * transcripts + a fixed probe set replayed whenever the persona /
   * output-contract fingerprint changes. Scores land in spend.db
   * (eval_runs / eval_scores); a per-axis average drop ≥ regression
   * threshold vs the previous run of the same kind raises an operator
   * alert. Judging is one Haiku call per sample — cents per week.
   */
  evals: z
    .object({
      enabled: z.boolean().default(true),
      /** Judge model — scores transcripts against the output contract. */
      judge_model: z.string().default("claude-haiku-4-5-20251001"),
      /** Transcript slices judged per weekly run. */
      weekly_samples: z.number().int().positive().max(30).default(8),
      /** Replay the fixed probe set when persona/system-prompt changes. */
      probe_on_persona_change: z.boolean().default(true),
      /** Model that GENERATES probe replies (empty = the main model). */
      probe_model: z.string().default(""),
      /** Alert when an axis average drops by at least this much. */
      regression_threshold: z.number().positive().default(2),
    })
    .prefault({}),
};

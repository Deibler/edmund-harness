import { z } from "zod";

/** How hard a model may be asked to think, least first. */
export const MODEL_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ModelEffort = (typeof MODEL_EFFORTS)[number];

/** The two CLIs a turn can run on. */
export const models = {
  claude: z
    .object({
      model: z.string().default("claude-opus-4-8[1m]"),
      timeout_seconds: z.number().int().positive().default(180),
      /**
       * Effort level for the current session — translated to the selected
       * CLI's reasoning-effort setting.
       * Higher = more thinking, slower + more expensive. Lower = fast and
       * cheap. `high` is Opus 4.8's own default and spends ~the same token
       * budget 4.7 did at `high` while scoring higher — the cost-neutral
       * quality default. Drop to `medium` (skips thinking on trivial turns)
       * if iMessage latency matters more than depth for your deployment.
       */
      effort: z.enum(MODEL_EFFORTS).default("high"),
      /** Legacy Claude setting. Codex uses its own context_window_tokens. */
      context_window_tokens: z.number().int().positive().optional(),
      /**
       * Claude Code plugin directories (each holding `.claude-plugin/
       * plugin.json`) loaded into every Claude worker and sub-agent that has
       * a shell, via `--plugin-dir`. Relative paths resolve against this
       * config file's directory. Codex gets none: its runner turns plugins off.
       */
      plugin_dirs: z.array(z.string()).default([]),
      /**
       * Model for detached sub-agents (scripts/agent-runner.ts — the
       * `agent` MCP tool's research workers). Separate knob so agent burn
       * doesn't have to ride the operator's model. Empty = agent-runner's
       * built-in default.
       */
      agent_model: z.string().default("claude-sonnet-5"),
      /** Detached-agent effort. Omitted = inherit the main effort. */
      agent_effort: z.enum(MODEL_EFFORTS).optional(),
      /** Sub-agents running at once, over all conversations; the rest wait
       *  their turn (src/agents/capacity.ts). */
      agent_max_running: z.number().int().positive().default(8),
      /**
       * Model for the two small helpers that have no setting of their own:
       * catch-up summaries and the research planner. Like every model
       * setting, its name decides which CLI runs it (a `gpt-*` name is run
       * by Codex). It was a constant in each until 2026-12-18.
       */
      background_model: z.string().default("claude-haiku-4-5"),
      /**
       * Effort for the satellite one-shot calls: the person maintainer and
       * its consolidation pass, the ghost, the eval judge, the skill
       * curator, catch-up summaries and the research planner. Omitted = no
       * effort flag, so each model runs at the CLI's own default. These calls
       * never inherit `effort`: when they did (2026-10-23 to 10-25), the
       * Haiku note pass thought about twice as long, averaged 41 s instead of
       * 11 s, and hit its 90 s timeout on 24 of 106 calls.
       */
      background_effort: z.enum(MODEL_EFFORTS).optional(),
      /**
       * Claude-only resident worker pool. When enabled, the daemon keeps `claude -p
       * --input-format stream-json` subprocesses warm per session and reuses
       * them across turns — eliminates the ~500-1500 ms Node/CLI cold start
       * and lets Anthropic prompt caching kick in across turns.
       *
       * Off by default until proven in production. Toggle with `pool.enabled`.
       */
      pool: z
        .object({
          enabled: z.boolean().default(false),
          /** Cap on concurrent resident workers. Each ≈ 200-400 MB RSS. */
          max_workers: z.number().int().positive().default(6),
          /** Evict a worker after this many ms of no activity. 10 min default. */
          idle_evict_ms: z.number().int().positive().default(600_000),
        })
        .prefault({}),
      /**
       * Claude-only auto-compact: when a session's context window exceeds N tokens,
       * inject Claude Code's built-in `/compact` into the warm worker
       * (see src/claude/auto-compact.ts).
       *
       * Triggered off the ACTUAL context size — the largest single API
       * call in the turn, from the per-iteration usage Claude Code
       * reports on `result ok` — not the turn-cumulative cache reads,
       * which sum every tool-loop round-trip and overstate the context
       * by ~(round-trips)× on tool-heavy turns.
       */
      auto_compact: z
        .object({
          enabled: z.boolean().default(true),
          /** Trip threshold on the largest single API call's context
           *  (cache_read + cache_creation + input). Default 800k. */
          threshold_tokens: z.number().int().positive().default(800_000),
        })
        .prefault({}),
    })
    .default({
      model: "claude-opus-4-8[1m]",
      timeout_seconds: 180,
      effort: "high",
      plugin_dirs: [],
      agent_model: "claude-sonnet-5",
      agent_max_running: 8,
      background_model: "claude-haiku-4-5",
      pool: { enabled: false, max_workers: 6, idle_evict_ms: 600_000 },
      auto_compact: {
        enabled: true,
        threshold_tokens: 800_000,
      },
    }),
  /**
   * Codex-only overrides. Every field is optional and falls back to the
   * matching `[claude]` value, so a deployment that never sets a gpt/codex
   * model is unaffected by this block existing.
   *
   * It exists because the two CLIs were sharing one set of numbers that are
   * only correct for one of them. `[claude] effort` is tuned for Opus and was
   * handed unchanged to a reasoning model that spends it very differently, and
   * `[claude] context_window_tokens` reached Codex as `model_context_window` —
   * telling gpt-5.6-sol it had 400k when `codex debug models` reports 272k.
   * Overstating the window removes the headroom Codex uses to manage its own
   * context, trading a managed re-anchor for a hard API limit.
   */
  codex: z
    .object({
      /** Reasoning effort for codex turns. Unset = inherit `[claude] effort`. */
      effort: z.enum(MODEL_EFFORTS).optional(),
      /**
       * `model_context_window` for codex turns. Unset — the default, and the
       * recommended setting — passes nothing, so Codex uses its own per-model
       * metadata. That is right for every model it knows and stays right when
       * the models change. Set this only to override a specific model on
       * purpose; it is NOT inherited from `[claude]`, which is the bug this
       * block exists to end.
       */
      context_window_tokens: z.number().int().positive().optional(),
      /**
       * Re-anchor threshold for codex threads. Unset = inherit
       * `[claude] auto_compact.threshold_tokens`. Codex `exec` cannot reach the
       * interactive `/compact` (verified: sending it as a prompt is treated as
       * literal text), so at this point the harness drops the thread id and the
       * next turn cold-starts from recent history.
       */
      threshold_tokens: z.number().int().positive().optional(),
      /**
       * Text the operator when the ChatGPT plan's allowance passes each of
       * these, once per window. At 100 every turn on a GPT model fails until
       * the window starts over. Empty turns the alert off.
       */
      allowance_alert_percent: z.array(z.number().min(1).max(100)).default([75, 90]),
    })
    .default({ allowance_alert_percent: [75, 90] }),
};

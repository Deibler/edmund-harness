import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { AudiencesSchema, PromptSectionsSchema, checkPromptSections } from "./audiences.ts";

/** How hard a model may be asked to think, least first. */
export const MODEL_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ModelEffort = (typeof MODEL_EFFORTS)[number];

const ContactSchema = z.object({
  name: z.string().optional(),
  handles: z.array(z.string()).min(1),
});

export const ConfigSchema = z.object({
  self: z.object({
    handles: z.array(z.string()).default([]),
  }),
  allowlist: z.object({
    dm: z.array(z.string()).default([]),
    groups: z.array(z.string()).default([]),
    /**
     * Handles that may not write to the assistant or use the website, whatever
     * else would let them in: `dm`, an open allowlist, a guest key.
     */
    blocked: z.array(z.string()).default([]),
  }),
  /**
   * Trust decisions, in one place. The defaults are the safe choice for a new
   * install. A deployment that wants the model to have the run of the host,
   * or wants every allowlisted contact treated as the operator, says so here
   * explicitly so the choice is visible in the config rather than implied by
   * an empty list.
   */
  security: z
    .object({
      /**
       * "sandboxed": Claude Code's built-in host tools (Bash, Read, Write,
       * Edit, Glob, Grep, NotebookEdit, WebFetch) are disallowed for every
       * session, the way they already are for guests; Codex keeps its own
       * sandbox and approval policy; model-authored scripts (data-trigger
       * predicates, refresh scripts) are not executed. The MCP tool surface
       * is unaffected. "full": Claude runs with bypassPermissions and Codex
       * with its sandbox and approvals disabled. The model can do anything
       * the user account running the daemon can.
       */
      model_host_access: z.enum(["sandboxed", "full"]).default("sandboxed"),
      /**
       * What an allowlisted handle that is not an operator gets. "contact":
       * this conversation only. No cross-chat messaging or errands, no
       * contact enumeration, no global or per-person recall scope, no global
       * self-memory writes, no skill publishing or marketplace installs.
       * "operator": every tool, as before this section existed. Groups are
       * always the contact tier under "contact", because the sender of a
       * group message is not known inside tool processes.
       */
      contact_tier: z.enum(["contact", "operator"]).default("contact"),
      /**
       * Handles that are the operator regardless of contact_tier. Empty
       * falls back to [alerts].operator_handle. Compared after handle
       * normalisation.
       */
      operator_handles: z.array(z.string()).default([]),
      /**
       * With [allowlist].dm empty, admit every DM sender. false means an
       * empty list admits nobody (guest access, if enabled, still applies).
       */
      open_dm_allowlist: z.boolean().default(false),
      /**
       * With [allowlist].groups empty, answer in any group that mentions the
       * assistant. false means an empty list registers no groups.
       */
      open_group_allowlist: z.boolean().default(false),
    })
    .default({
      model_host_access: "sandboxed",
      contact_tier: "contact",
      operator_handles: [],
      open_dm_allowlist: false,
      open_group_allowlist: false,
    }),
  /**
   * Keyed guest access — lets an unknown DM sender through the gate when they
   * present an active campaign key, and admits handles vouched by
   * co-membership in a registered group. Guests get the full persona on a
   * conversation-scoped session with a reduced tool surface; see
   * docs/design/guest-access-plan.md. `enabled = false` (the default) is the
   * exact pre-guest gate behavior.
   */
  guest_access: z
    .object({
      enabled: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * One campaign per audience: an access key, a context markdown file
   * appended to keyed guests' system prompts, and per-campaign limits.
   * Key matching is case-insensitive everywhere (activation scan, dedupe).
   */
  guest_campaigns: z
    .array(
      z.object({
        /** The access key a sender must include in a DM. >= 8 chars so a
         *  casual word can't collide with it in normal conversation. */
        key: z.string().min(8, "guest campaign keys must be >= 8 chars"),
        /** Human label — used in operator alerts ("<label> key activated"). */
        label: z.string().min(1),
        /** Markdown file (repo-relative) appended to guest system prompts. */
        context: z.string().min(1),
        /** Optional ISO date. Past it the key is inert AND replies stop. */
        expires: z
          .string()
          .refine((s) => !Number.isNaN(Date.parse(s)), "expires must be an ISO date")
          .optional(),
        /** Lifetime USD ceiling for the campaign, via the spend ledger. */
        max_spend_usd: z.number().positive().optional(),
        /** Per-campaign daily message ceiling. */
        max_messages_per_day: z.number().int().positive().optional(),
        /** What this campaign's keyed guests can use. "guest": the reduced
         *  guest surface. "allowlisted": the loadout an allowlisted DM gets
         *  ([security] contact_tier and model_host_access); caps, expiry and
         *  the campaign context still apply. */
        loadout: z.enum(["guest", "allowlisted"]).default("guest"),
      }),
    )
    .superRefine((campaigns, ctx) => {
      const seen = new Set<string>();
      for (const c of campaigns) {
        const norm = c.key.trim().toLowerCase();
        if (seen.has(norm)) {
          ctx.addIssue({ code: "custom", message: `duplicate guest campaign key "${c.key}"` });
        }
        seen.add(norm);
      }
    })
    .default([]),
  identity: z.object({
    names: z.array(z.string()).default(["claude"]),
  }),
  /** The human operator who runs this assistant. The system prompt tells the
   *  assistant who that is via the `{{owner}}` token, and tells it not to give
   *  the name out when it explains itself; empty ⇒ the prompt falls back to
   *  the generic "your operator". */
  owner: z
    .object({
      name: z.string().default(""),
    })
    .prefault({}),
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
  paths: z
    .object({
      chat_db: z.string().default("~/Library/Messages/chat.db"),
      data_dir: z.string().default("./data"),
      /** Every log: the operational log, the channels, and what launchd captures. */
      logs_dir: z.string().default("./logs"),
    })
    .default({ chat_db: "~/Library/Messages/chat.db", data_dir: "./data", logs_dir: "./logs" }),
  resources: z
    .object({
      /** Start releasing reconstructable caches and idle workers here. */
      memory_soft_mb: z.number().int().positive().default(4096),
      /** Gracefully recycle the launchd daemon after a sustained breach. */
      memory_hard_mb: z.number().int().positive().default(7168),
      sample_seconds: z.number().int().min(5).default(15),
      sustained_samples: z.number().int().min(2).default(3),
      restart_on_hard_limit: z.boolean().default(true),
    })
    .refine((v) => v.memory_soft_mb < v.memory_hard_mb, {
      message: "resources.memory_soft_mb must be below memory_hard_mb",
    })
    .prefault({}),
  /**
   * The security watch (src/watch/): every tool call a worker makes is put
   * through a set of tripwires, and one that trips is reviewed by a small
   * model before or after it runs.
   */
  watch: z
    .object({
      /**
       *   "off"      no hook on workers, nothing recorded.
       *   "observe"  everything is recorded, judged and alerted on, and
       *              nothing is stopped. The way to try it on a new machine.
       *   "enforce"  calls that cannot be undone wait for the judge, and
       *              what is judged serious is refused and contained.
       */
      mode: z.enum(["off", "observe", "enforce"]).default("observe"),
      /** The model that reviews a trip. Measured at 2.1 to 2.5 s a verdict (2026-11-25). */
      judge_model: z.string().default("claude-haiku-5-5"),
      /** How long a held call waits for a verdict before it is let through, flagged. */
      hold_seconds: z.number().min(1).max(15).default(6),
      /** Shares and tunnels expire within this unless the operator approved longer. */
      max_share_days: z.number().int().min(1).default(30),
    })
    .prefault({}),
  /** How long logs are kept and how large they may grow (src/util/log-files.ts). */
  logs: z
    .object({
      /** Days a channel file or a rotated day of daemon.log is kept. */
      retention_days: z.number().int().min(1).default(30),
      /** Days a file stays plain text before it is compressed. */
      compress_after_days: z.number().int().min(1).default(2),
      /** Everything under logs/ except the archive stays below this. */
      max_total_mb: z.number().int().min(50).default(2048),
      /** A log launchd or a tunnel appends to is archived and emptied past this. */
      capture_max_mb: z.number().int().min(1).default(20),
      /** How often memory, CPU, GPU, disk and the process tree are sampled. 0 turns it off. */
      resource_sample_seconds: z.number().int().min(0).default(60),
    })
    .prefault({}),
  keys: z
    .object({
      openai: z.string().default(""),
      gemini: z.string().default(""),
      elevenlabs: z.string().default(""),
      openrouter: z.string().default(""),
      brave: z.string().default(""),
      /** OpenRouter MANAGEMENT key (openrouter.ai/settings/provisioning-keys —
       *  OpenRouter renamed "provisioning" to "management" in 2026; same
       *  thing). Mints and edits per-person keys for [credits]; cannot run
       *  models. */
      openrouter_provisioning: z.string().default(""),
      /** Stripe secret key (sk_live_… / sk_test_…) — creates Checkout Sessions. */
      stripe_secret: z.string().default(""),
      /** Stripe publishable key (pk_…). Not needed for the hosted checkout
       *  page; accepted so it can live beside the others for an embedded form later. */
      stripe_publishable: z.string().default(""),
      /** Stripe webhook endpoint signing secret (whsec_…). Unset ⇒ every webhook rejected. */
      stripe_webhook_secret: z.string().default(""),
    })
    .default({
      openai: "",
      gemini: "",
      elevenlabs: "",
      openrouter: "",
      brave: "",
      openrouter_provisioning: "",
      stripe_secret: "",
      stripe_publishable: "",
      stripe_webhook_secret: "",
    }),
  /**
   * `[shelf]` — permanent links for what Edmund hands people (src/shelf/).
   * `origin` is the public base the kitchen host's named tunnel serves, e.g.
   * "https://kitchen.example.com"; files are served at <origin>/shelf/<token>/.
   * Empty = no shelf: the `shelve` tool says so instead of returning a link.
   */
  shelf: z.object({ origin: z.string().default("") }).default({ origin: "" }),
  tools: z
    .object({
      stt_model: z.string().default("whisper-1"),
      /**
       * Local speech-to-text with whisper.cpp, tried before any hosted
       * backend: a ggml model file and the `whisper-cli` binary. A relative
       * model path resolves against the data dir. When the model file or the
       * binary is missing, transcription falls back to the hosted backend.
       * Hosted STT failed 30 times in one week when its prepaid balance ran
       * low; local transcription of a 9 s voice note takes under a second.
       */
      local_stt_model: z.string().default("models/ggml-small.en.bin"),
      whisper_cli: z.string().default("whisper-cli"),
    })
    .default({
      stt_model: "whisper-1",
      local_stt_model: "models/ggml-small.en.bin",
      whisper_cli: "whisper-cli",
    }),
  /**
   * `[sms]` — outbound/inbound SMS through Twilio.
   *
   * Disabled by default and inert when disabled: no routes mount, no
   * deliverer registers, and an `sms:` session cannot be created. Turning it
   * on is the only thing that lets the harness spend money on messaging.
   *
   * Credentials are read from the environment, never from this file:
   * TWILIO_ACCOUNT_SID / TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET, plus
   * TWILIO_AUTH_TOKEN which is required SEPARATELY because webhook signature
   * validation can only be done with the auth token — an API key secret
   * cannot sign, and using one would reject every inbound message.
   */
  sms: z
    .object({
      enabled: z.boolean().default(false),
      /** Messaging Service SID (MG…). Strongly preferred over `from`: it owns
       *  the A2P campaign association, and sending from a bare number
       *  bypasses it. */
      messaging_service_sid: z.string().optional(),
      /** Fallback sender in E.164. Only used when no messaging service is set. */
      from: z.string().optional(),
      /** Public HTTPS origin the Twilio webhook is reached on. Signature
       *  validation hashes the URL Twilio dialed, so this must match the
       *  address configured in the Twilio console exactly. */
      public_base_url: z.string().optional(),
      /** Max SMS segments per outbound part. 3 ≈ 459 GSM-7 characters. */
      max_segments_per_message: z.number().int().positive().max(10).default(3),
      /** Max parts per reply. Beyond this the reply is truncated rather than
       *  sent — a nine-part text is worse than a short one. */
      max_parts: z.number().int().positive().max(10).default(3),
      /** Rewrite smart punctuation to GSM-7 before sending. One curly quote
       *  otherwise forces UCS-2 and roughly triples the segment count. */
      normalize_to_gsm7: z.boolean().default(true),
      /** True when Twilio Advanced Opt-Out answers STOP/HELP/START itself.
       *  Leaving this on while also replying here sends two messages. */
      carrier_handles_keywords: z.boolean().default(true),
      /** Reply body for HELP when we answer it ourselves. */
      help_text: z
        .string()
        .default(
          "This is an automated assistant line. Reply STOP to unsubscribe. Msg & data rates may apply.",
        ),
      /** Numbers allowed to start a conversation. With entries, this list
       *  alone decides. Empty = the rule in src/sms/admission.ts: people the
       *  operator can name, people the line already has a tie to. */
      allowlist: z.array(z.string()).default([]),
      /** History lines pulled from the SMS transcript on a cold start. */
      history_messages: z.number().int().nonnegative().default(20),
      /** Loopback port the daemon's webhook listener binds. The named
       *  Cloudflare tunnel is the only route in from outside. */
      webhook_port: z.number().int().positive().default(4790),
      /** Admit SMS from numbers nobody has ever heard of. Off by default: a
       *  phone number is publicly dialable in a way an iMessage address is
       *  not, and an unknown sender reaching the model would arrive OUTSIDE
       *  the guest-tier machinery (sms sessions are not imessage:dm: keys).
       *  Turning this on is a deliberate act. Off, such a text is held and
       *  the operator told (src/sms/held.ts); it is never dropped. */
      allow_unknown_senders: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * `[grok]` — talk to Edmund from Grok (the Tesla's voice assistant) through
   * a custom MCP connector. Off by default and inert when off: no listener,
   * no deliverer, no session.
   *
   * The listener binds loopback only; a Cloudflare tunnel is the way in from
   * outside, and every request must carry `token`. See src/grok/.
   */
  grok: z
    .object({
      enabled: z.boolean().default(false),
      /** Whose Edmund this is: the handle the connector's turns run as. They
       *  run inside that person's own iMessage DM session, as one more message
       *  in the thread. Required when enabled. */
      handle: z.string().optional(),
      /** Loopback port for the MCP listener (the tunnel's target). */
      port: z.number().int().positive().default(4796),
      /** Long random bearer token. Required when enabled; without one the
       *  listener refuses to start rather than run open. */
      token: z.string().min(24).optional(),
      /** Where the token may be presented. "both" accepts the Authorization
       *  header and a `?key=` query parameter, for connector UIs that only
       *  take a URL. Narrow it once Grok's connector auth is known. */
      auth_mode: z.enum(["both", "bearer", "query"]).default("both"),
      /** How long a spoken request waits for the answer before Edmund says
       *  he is working on it. The turn keeps running and the reply is texted. */
      answer_timeout_ms: z.number().int().positive().default(25_000),
      /** What Grok is told when the answer is not ready in time. */
      slow_reply: z.string().default("Edmund's working on it, he'll text you the answer."),
      /** Longest message accepted, in characters. */
      max_message_chars: z.number().int().positive().default(1_000),
      /** Longest spoken reply returned, in characters; cut at a sentence. */
      max_reply_chars: z.number().int().positive().default(700),
      /** Authenticated requests per minute, all methods. */
      requests_per_minute: z.number().int().positive().default(60),
      /** Turns started per minute: a turn costs money, a listing does not. */
      asks_per_minute: z.number().int().positive().default(6),
      /** Failed authentications per source before it is shut out for ten minutes. */
      max_auth_failures: z.number().int().positive().default(10),
      /** Extra words for the model about who may be calling through the
       *  connector: the names of this person's Grok bots and what they are like
       *  ("Glep is a deliberately simple bot"). Shown in the envelope of a turn
       *  that holds a connector request; empty adds nothing. */
      caller_note: z.string().default(""),
      /**
       * `[grok.bots.<name>]` — Grok Bots (xAI's always-on cloud agents) Edmund
       * may hand tasks to with `grokbot_task`. Each is a routine with a webhook
       * trigger: `webhook_url` is the trigger's URL and `key` is the bearer key
       * Grok shows with it. Both live only in this file (gitignored) and are
       * never logged. Empty: the tool says what the owner has to set up. A bot may
       * also have its own `connector_token` (see below) to call back with.
       */
      bots: z
        .record(
          z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "a bot name is letters, digits, - or _"),
          z.object({
            webhook_url: z.string().url(),
            key: z.string().min(1),
            /** This bot's own key for the Edmund connector (`?key=` or a bearer
             *  token on /grok/mcp). A request that presents it is this bot, so
             *  the envelope names the caller from the key rather than from the
             *  bot introducing itself. Distinct from `key`, which is the bot's
             *  webhook key that Edmund sends. `openssl rand -hex 32`. Without
             *  one the bot calls on the shared `[grok].token`. */
            connector_token: z.string().min(24).optional(),
            /** What Edmund calls the bot in the envelope ("Grok Bot", "Glep").
             *  Defaults to the table name. */
            label: z.string().min(1).max(60).optional(),
            /** One line on what the bot is like, shown with its name when it
             *  calls on its own key ("a deliberately simple Grok bot"). */
            description: z.string().max(200).optional(),
          }),
        )
        .default({}),
    })
    .prefault({}),
  /**
   * FaceTime calls (src/calls/). A call is a voice mode of an existing
   * conversation, not a conversation of its own: a contact's call runs in
   * their DM session and a group's in the group session, so what was said on
   * the call and in Messages is one history. Off by default.
   */
  facetime: z
    .object({
      enabled: z.boolean().default(false),
      /** Who Edmund may call and whose calls he answers. Entries: a handle, a
       *  group chat GUID, "operator" (the [security] operator handles), or
       *  "contacts" (anyone in his contacts). Empty admits nobody. */
      allow: z.array(z.string()).default([]),
      /** Never called and never answered. Wins over `allow`. */
      deny: z.array(z.string()).default([]),
      /** Hard cap on one call. The model gets a warning a minute before. */
      max_call_minutes: z.number().int().positive().default(30),
      /** Longest an incoming call rings while Edmund gets ready to speak. */
      ring_answer_ms: z.number().int().positive().default(6000),
      /** Silence after the caller's speech that ends their turn. */
      endpoint_ms: z.number().int().positive().default(700),
      /** Where Edmund's voice plays: the play-only half of the split virtual
       *  mic (native/facetime/driver/build.sh). */
      mouth_device: z.string().default("Edmund Feed"),
      /** The record-only half, which hears mouth_device. FaceTime must be
       *  listening on exactly this device before Edmund speaks. */
      mic_device: z.string().default("Edmund Mic"),
      /** Bundle IDs of the processes that render call audio. Their output
       *  is tapped for Edmund's ear and muted on every speaker. */
      call_audio_processes: z.array(z.string()).default(["com.apple.avconferenced"]),
      /** Reasoning effort while a call is live: a spoken reply waits on the
       *  model's thinking, and slow work goes to background agents anyway
       *  (model/call-loadout.ts). The model stays the conversation's own. */
      effort: z.enum(MODEL_EFFORTS).default("low"),
      /** Model while a call is live. Opus took 3-8 s to start each spoken
       *  reply; Sonnet starts in under a second. Empty keeps the
       *  conversation's own model. */
      model: z.string().default("claude-sonnet-5-5"),
      /** Keep the last 30 audio clips the turn detector scored, with their
       *  scores, in data/run/facetime/turn-clips, to tune turn-taking. These are
       *  recordings of callers: leave off unless diagnosing. */
      keep_turn_clips: z.boolean().default(false),
      /** Kokoro voice for Edmund. Empty means bm_daniel, his mirror voice. */
      kokoro_voice: z.string().default(""),
      /** Said when a call connects and Edmund's own opening line is not
       *  written yet, so nobody picks up to silence. Empty says nothing. */
      opener: z.string().default("Hello?"),
      /** Short sounds of thinking. One is said when the caller has finished
       *  and Edmund's reply has not begun `thinking_sound_after_ms` after
       *  they stopped. Kokoro reads "Mm" and "Mhm" as letters: use words it
       *  can say. An empty list, or zero, turns them off. */
      thinking_sounds: z.array(z.string()).default(["Hmm.", "Let's see.", "Um,"]),
      thinking_sound_after_ms: z.number().int().nonnegative().default(2000),
      /** Seconds of quiet on both sides before Edmund is told, so he can check
       *  they are still there or end the call. Zero never tells him. */
      quiet_check_seconds: z.number().int().nonnegative().default(12),
    })
    .prefault({}),
  /**
   * The voice lab (src/calls/providers/web/): a page on the local network for
   * talking to Edmund the way a call does (same conversation, model, voice and
   * turn-taking) without FaceTime, and for tuning his voice. Whoever opens it
   * talks to him as the operator, so it needs the key in data/secrets/voice-lab/key
   * and a private network address. Off by default.
   */
  voice_lab: z
    .object({
      enabled: z.boolean().default(false),
      port: z.number().int().positive().default(4850),
      /** "0.0.0.0" to reach it from other computers; "127.0.0.1" for this Mac only. */
      host: z.string().default("0.0.0.0"),
    })
    .prefault({}),
  triggers: z
    .object({
      /** Model-authored data triggers (URL/app_js probes + predicates),
       *  evaluated by the daemon; fire = one-shot cron into the session. */
      enabled: z.boolean().default(true),
      /** Watcher loop tick; each trigger also has its own check interval. */
      tick_seconds: z.number().int().positive().default(60),
    })
    .prefault({}),
  /** `[radaromega]` — owned by integrations/radaromega/config.ts. Kept opaque
   *  here so the integration can be deleted without editing this schema. */
  radaromega: z.unknown().optional(),
  openrouter: z
    .object({
      /** Hard ceiling — the model can never pick an image model above this USD price per output image. */
      max_image_price_usd: z.number().positive().default(0.2),
      /** Hard ceiling USD per second of generated video. */
      max_video_price_per_second_usd: z.number().positive().default(0.5),
      /**
       * Hard ceiling on the audio model's primary-price field. Unit depends
       * on the model: USD/song for music models (Lyria), USD/min (≈) for
       * token-streamed TTS. Tune if you want to allow full-length songs at
       * $0.08 vs capping to sub-$0.05 clips.
       */
      max_audio_price_usd: z.number().positive().default(0.1),
      /** Fallback model when the model doesn't pick one. */
      /** Used for text-to-image (no reference photos attached). */
      default_image_model: z.string().default("google/gemini-3.1-flash-image-preview"),
      /** Used automatically when the model passes reference_images — reference-fidelity models beat creative-gen models for "put a hat on her" edits. */
      default_edit_model: z.string().default("black-forest-labs/flux.2-pro"),
      default_video_model: z.string().default("google/veo-3.1"),
      default_audio_model: z.string().default("openai/gpt-4o-audio-preview"),
      default_audio_voice: z.string().default("alloy"),
      /** Seconds between job-status polls for async video generation. */
      video_poll_interval_s: z.number().int().positive().default(20),
      /** Max wait for a video job before giving up. */
      video_max_wait_s: z.number().int().positive().default(600),
    })
    .default({
      max_image_price_usd: 0.2,
      max_video_price_per_second_usd: 0.5,
      max_audio_price_usd: 0.1,
      default_image_model: "google/gemini-3.1-flash-image-preview",
      default_edit_model: "black-forest-labs/flux.2-pro",
      default_video_model: "google/veo-3.1",
      default_audio_model: "openai/gpt-4o-audio-preview",
      default_audio_voice: "alloy",
      video_poll_interval_s: 20,
      video_max_wait_s: 600,
    }),
  /**
   * Per-person generation credits. Each DM gets its own provisioned
   * OpenRouter key whose spending limit is what that person has paid in;
   * they top it up from the Credits tab of their portal link. Groups, the
   * operator (alerts.operator_handle) and anyone switched to "house" on the
   * dashboard Credits page keep generating on keys.openrouter. See
   * docs/design/generation-credits-plan.md.
   */
  credits: z
    .object({
      enabled: z.boolean().default(false),
      /** Free credit a new wallet starts with. 0 = the first generation
       *  refuses and sends the top-up link. */
      starter_usd: z.number().min(0).default(0),
      /** Below this, every generation result carries a top-up nudge. */
      low_watermark_usd: z.number().min(0).default(1),
      /** Generation credit granted per $1 paid. Stripe takes 2.9% + $0.30 and
       *  OpenRouter charges 5.5% to buy credit; 0.90 leaves the operator
       *  absorbing about a cent on the dollar, 0.87 is neutral. */
      credit_ratio: z.number().positive().max(1).default(0.9),
      min_topup_usd: z.number().positive().default(5),
      max_topup_usd: z.number().positive().default(200),
      presets_usd: z.array(z.number().positive()).default([5, 10, 20]),
      /** Line-item name on the Stripe checkout page and receipt. */
      product_name: z.string().default("Edmund generation credit"),
      /** Existing Stripe Product (prod_…) the line item references, so every
       *  top-up rolls up under one product in Stripe. Empty = describe the
       *  product inline by name. */
      stripe_product_id: z.string().default(""),
      /** Product tax code (txcd_…) used when no stripe_product_id is set.
       *  Accounts on Stripe Managed Payments refuse line items without one.
       *  Default: AI as a Service, cloud based, personal use. */
      stripe_tax_code: z.string().default("txcd_10105001"),
    })
    .refine((v) => v.min_topup_usd <= v.max_topup_usd, {
      message: "credits.min_topup_usd must not exceed max_topup_usd",
    })
    .default({
      enabled: false,
      starter_usd: 0,
      low_watermark_usd: 1,
      credit_ratio: 0.9,
      min_topup_usd: 5,
      max_topup_usd: 200,
      presets_usd: [5, 10, 20],
      product_name: "Edmund generation credit",
      stripe_product_id: "",
      stripe_tax_code: "txcd_10105001",
    }),
  behavior: z
    .object({
      /** Max chars per iMessage chunk. */
      chunk_chars: z.number().int().positive().default(1800),
      /**
       * Idle debounce window for batching rapid-fire messages: each new
       * message resets the timer, so a burst flushes as one turn once the
       * sender pauses. 0 = no batching (flush immediately).
       */
      debounce_ms: z.number().int().nonnegative().default(1500),
      /**
       * Hard cap on how long a burst can hold the batch open. Even if the
       * sender keeps typing, the queue flushes after this many ms from the
       * first queued message. Keeps a chatty user from stalling forever.
       * Must be ≥ `bare_attachment_debounce_ms` + headroom or a bare photo
       * gets cut off before its caption arrives.
       */
      debounce_max_ms: z.number().int().nonnegative().default(10_000),
      /**
       * Debounce window when the queued message carries an attachment AND
       * its own caption text. Short — the message is self-contained, so a
       * quick answer is fine — but non-zero so a follow-up still batches.
       */
      attachment_debounce_ms: z.number().int().nonnegative().default(600),
      /**
       * Debounce window for a *bare* attachment (image/file with no text of
       * its own). Longer than the others: a bare photo is very often followed
       * a beat later by a caption or a question ("here's the thing" → "what
       * do you think?"), and answering the photo before that lands produces
       * two replies to what the sender meant as one message.
       */
      bare_attachment_debounce_ms: z.number().int().nonnegative().default(4000),
      /**
       * Debounce window for VOICE sessions (the mirror). Much shorter than
       * `debounce_ms`: the mic's VAD has already decided the speaker stopped,
       * so a transcript arriving here is a finished thought, not one burst of
       * a still-typing sender. Charging it the full typing debounce added
       * that delay to every spoken turn before the model even started —
       * dead air the user hears as lag. Kept non-zero so two utterances
       * that land back-to-back still fold into a single turn.
       */
      voice_debounce_ms: z.number().int().nonnegative().default(250),
      /**
       * If a message arrives while Claude is mid-turn for that thread, re-run
       * the turn once with the drafted reply + the new message(s) so the
       * model can synthesize one coherent answer (or keep its draft with
       * `KEEP_DRAFT`). Off = the new message just becomes the next turn.
       */
      coalesce_pending: z.boolean().default(true),
      /**
       * Liveness fallback: if a turn has run this many seconds with NO
       * user-facing sign of life, show the typing bubble.
       *
       * Typing normally starts as soon as the model emits a text block or does a
       * mid-turn send. A turn that only thinks and calls tools emits neither, so
       * it used to sit silent — and the harness filled that silence with a canned
       * "still on it" text instead, which landed as filler in front of the real
       * reply. The bubble says the same thing the way a person does, and clears
       * itself when the reply arrives.
       *
       * 0 disables. Replaces `working_notice_seconds`, which sent the text.
       */
      liveness_typing_seconds: z.number().int().nonnegative().default(15),
      /**
       * Durable ack-after-processing: every accepted inbound row is recorded
       * in state.db (inbound_ack) BEFORE the watcher cursor advances, and the
       * record is only deleted once a turn has answered it. Boot replays any
       * survivors through the catch-up coalescer, so a daemon killed inside
       * the debounce window can no longer silently lose a message. Off =
       * pre-2026-07 behavior (cursor advance alone marks a row as handled).
       */
      durable_pending_ack: z.boolean().default(true),
      /**
       * Master enable for native inline reply threading (the IMCore-bridge
       * `--reply-to`). When on, replies are still PLAIN by default — the model
       * opts a given reply into threading (prefix `[thread]`, or `send_message`
       * with `reply_to`). When off, no threading happens at all, ever.
       */
      reply_threading: z.boolean().default(true),
      /** How many past messages to show on a new session (cold start). */
      history_messages: z.number().int().nonnegative().default(20),
      /** If true, inject history on every turn (usually unnecessary since claude --resume remembers). */
      history_always: z.boolean().default(false),
      /** Inject the group participant roster on every group turn. */
      participant_roster: z.boolean().default(true),
      /** Reset session (cold-start next turn) if no activity for this long. 0 = never. */
      session_idle_hours: z.number().nonnegative().default(72),
      /** Auto-transcribe inbound audio attachments with Whisper before Claude sees them. */
      transcribe_inbound_audio: z.boolean().default(true),
      /**
       * Fire an iMessage typing indicator the moment an inbound is accepted
       * for a turn — before the model is even invoked. The user sees the
       * "…" bubble within ~10 ms instead of waiting 3-15s for the model to
       * (maybe) call `activate_typing` itself. Requires `imsg` on PATH.
       * The model can still call `activate_typing` mid-turn to extend.
       */
      auto_typing: z.boolean().default(true),
      /** Group history segmenter: silence (minutes) that ends a conversation
       *  thread. Anything older than this gap is treated as a separate
       *  conversation — out of scope for the current invocation unless the
       *  model explicitly fetches it via get_thread_context / catch_me_up. */
      thread_break_minutes: z.number().int().positive().default(30),
      /** Within a thread, gaps (minutes) above this get a visible `--- Xm gap ---`
       *  marker injected in the rendered history, so the model can see
       *  topic-shift boundaries without doing timestamp arithmetic. */
      topic_shift_minutes: z.number().int().positive().default(5),
      /** Hard cap on messages rendered per active segment. If the segment is
       *  longer, the tail is kept and a "(N earlier messages omitted)" line
       *  is prefixed; the model can fetch them with get_thread_context. */
      history_max_per_segment: z.number().int().positive().default(30),
      /** How many candidate messages to fetch before segmenting. Generous —
       *  the segmenter trims down. Tune up if very long active threads (>80
       *  msgs without a 30m break) become common. */
      history_candidate_window: z.number().int().positive().default(80),
      /** When true, load venue-specific guidance from two separate prompt
       *  files (persona/VENUE_GROUP.md, persona/VENUE_DM.md) instead of
       *  using the hard-coded venue blurb in code. Lets you tune the two
       *  contexts independently — group chats need social-dynamics
       *  guidance the DM prompt would never use, and vice versa.
       *  When false, falls back to the legacy single-blurb behavior. */
      separate_group_prompts: z.boolean().default(true),
      /** Most of a person's file the system prompt carries, in KB. The file
       *  is never cut; past this the prompt keeps the principles, profile,
       *  dynamic, newest open items and the newest of the rest
       *  (`src/model/subject.ts`). Every KB here is in every turn of the
       *  conversation. */
      subject_budget_dm_kb: z.number().positive().default(12),
      /** The same for a group's file. */
      subject_budget_group_kb: z.number().positive().default(8),
      /** Automatic catch_me_up nudge threshold. When the model is invoked
       *  in a group and more than this many messages have accumulated
       *  since its last reply, the envelope inserts a prominent hint
       *  telling it to call `catch_me_up` before responding. 0 = disabled.
       *  Counted across the candidate window, so the effective cap is
       *  history_candidate_window (default 80). */
      auto_catchup_threshold: z.number().int().nonnegative().default(25),
      /** On boot, coalesce any messages that piled up while the daemon was down into ONE turn
       *  per chat (flagged so the model knows it was offline and replies once or stays silent)
       *  instead of replaying them one-by-one. Prevents the recovery group-chat spam. */
      catchup_on_boot: z.boolean().default(true),
      /** Max chats catching up concurrently on recovery — backpressure so a big backlog drains
       *  steadily instead of swamping the worker pool. */
      catchup_concurrency: z.number().int().positive().default(3),
    })
    // Self-healing invariant: debounce_max_ms CLAMPS every other debounce
    // window (pipeline.ts applies min(window, maxMs)), so a max below the
    // bare-attachment grace silently re-enables the photo-before-caption
    // double-reply bug. Observed live 2026-07-28: debounce_max_ms=1000 cut
    // the 4000ms grace to 1s. Raise + warn instead of rejecting so a bad
    // edit can't keep the daemon from booting.
    .transform((b) => {
      if (b.debounce_max_ms > 0 && b.debounce_max_ms < b.bare_attachment_debounce_ms) {
        console.warn(
          `[config] behavior.debounce_max_ms (${b.debounce_max_ms}) < bare_attachment_debounce_ms (${b.bare_attachment_debounce_ms}) — it clamps every debounce window, so bare photos would flush before their caption arrives. Raising it to ${b.bare_attachment_debounce_ms}.`,
        );
        return { ...b, debounce_max_ms: b.bare_attachment_debounce_ms };
      }
      return b;
    })
    .prefault({
      chunk_chars: 1800,
      debounce_ms: 1500,
      debounce_max_ms: 10_000,
      attachment_debounce_ms: 600,
      bare_attachment_debounce_ms: 4000,
      voice_debounce_ms: 250,
      coalesce_pending: true,
      durable_pending_ack: true,
      reply_threading: true,
      history_messages: 20,
      history_always: false,
      participant_roster: true,
      session_idle_hours: 72,
      transcribe_inbound_audio: true,
      auto_typing: true,
      thread_break_minutes: 30,
      topic_shift_minutes: 5,
      history_max_per_segment: 30,
      history_candidate_window: 80,
      separate_group_prompts: true,
      subject_budget_dm_kb: 12,
      subject_budget_group_kb: 8,
      auto_catchup_threshold: 25,
      catchup_on_boot: true,
      catchup_concurrency: 3,
    }),
  alerts: z
    .object({
      /** Where to deliver operator alerts (auth failures, runner crashes, etc.). Phone/email. Empty = alerts disabled. */
      operator_handle: z.string().default(""),
      /** Minimum minutes between alerts with the same error signature. Prevents spam during persistent outages. */
      min_interval_minutes: z.number().int().positive().default(30),
    })
    .default({ operator_handle: "", min_interval_minutes: 30 }),
  /**
   * The watch outside this Mac (`scripts/heartbeat-watch/`): a beat every few
   * minutes to a Cloudflare Worker, which texts the operator when they stop.
   * `bun scripts/heartbeat-watch/deploy.ts` deploys it and fills this in.
   */
  heartbeat: z
    .object({
      /** The Worker's address. Empty = no beats. */
      url: z.string().default(""),
      /** Shared with the Worker, sent as a bearer token. */
      secret: z.string().default(""),
      /** Minutes between beats; well under the Worker's silence limit (15). */
      every_minutes: z.number().int().positive().max(10).default(5),
    })
    .default({ url: "", secret: "", every_minutes: 5 }),
  dashboard: z
    .object({
      /** HTTP port for the local dashboard server. */
      port: z.number().int().positive().default(4747),
      /** Bind address. "127.0.0.1" = this Mac only (default); "0.0.0.0" = every interface, which puts a PIN-gated http UI on your LAN. */
      bind: z.string().default("127.0.0.1"),
      /** Bun.password.hash of the dashboard PIN. Set via `bun run dashboard:set-pin <pin>`. Empty = dashboard refuses logins. */
      pin_hash: z.string().default(""),
      /** How long a login cookie stays valid. */
      session_days: z.number().int().positive().default(30),
      /**
       * Public base URL (e.g. https://edmund.example.com) used when tools build
       * links that the user opens on their phone. Set this if you've put a
       * tunnel (cloudflared, ngrok, tailscale funnel) in front of the
       * dashboard; otherwise tools fall back to http://<LAN-IP>:<port> which
       * only works when the phone is on the same network as the host Mac.
       */
      external_url: z.string().default(""),
      /** Public-only listener: serves ONLY the token-gated user routes
       *  (/u portal, /pay) with a 404 for everything else. Bound to
       *  127.0.0.1 — reachable exclusively through the cloudflared tunnel
       *  (scripts/setup-portal-tunnel.sh). The PIN dashboard/API/SPA stay
       *  on `port` and are never exposed. */
      public_port: z.number().int().positive().default(4749),
      /** Path of the Texts app, the window onto the dashboard's /texts page
       *  (native/texts-app/build.sh builds it and prints the path). When set,
       *  the dashboard opens it, in the background, each time it starts: the
       *  SMS line's window is then there whenever the harness is. Empty, the
       *  app is only ever opened by hand. A leading `~/` is the home folder. */
      texts_app: z.string().default(""),
    })
    .default({
      port: 4747,
      bind: "127.0.0.1",
      pin_hash: "",
      session_days: 30,
      external_url: "",
      public_port: 4749,
      texts_app: "",
    }),
  /** `[cloudflare]` — owned by integrations/cloudflare-browser/config.ts. */
  cloudflare: z.unknown().optional(),
  /** `[kitchen]` — owned by integrations/kitchen/config.ts. */
  kitchen: z.unknown().optional(),
  /** `[printer]` — owned by integrations/printer/config.ts. */
  printer: z.unknown().optional(),
  /** `[pixelbar]` — owned by integrations/pixelbar/config.ts. */
  pixelbar: z.unknown().optional(),
  /** `[grok_cli]` — owned by integrations/grok-cli/config.ts. */
  grok_cli: z.unknown().optional(),
  contacts: z.array(ContactSchema).default([]),
  /** Lists of people, named once, for the settings that say who may
   *  (src/config/audiences.ts). */
  audiences: AudiencesSchema,
  /** Parts of the system prompt kept to an audience: a file in persona/ each,
   *  and who gets it (src/model/prompt-sections.ts). */
  prompt_sections: PromptSectionsSchema,
  /**
   * Stuck-session recovery sweep. Periodically checks for sessions where
   * the user sent a message and we never replied; heals known structural
   * errors (32 MB request limit, oversized images, stale session ids)
   * and invokes the model with a recovery-context envelope so it decides
   * whether to reply, stay silent, or pivot. See docs/design/recovery-plan.md.
   */
  recovery: z
    .object({
      enabled: z.boolean().default(true),
      /** How often the sweep runs. */
      sweep_interval_seconds: z.number().int().positive().default(60),
      /** Minimum age of an unanswered inbound before recovery may fire. */
      stale_threshold_seconds: z.number().int().positive().default(90),
      /** Per-session cooldown between recovery attempts. */
      cooldown_minutes: z.number().int().positive().default(30),
      /** Operator alert after this many consecutive heal failures for one session. */
      max_heal_failures_before_alert: z.number().int().positive().default(3),
      /** Sessions older than this since last inbound are considered dormant. */
      max_age_hours: z.number().int().positive().default(24),
      /**
       * Fallback notice — the never-go-silent backstop. If a thread still
       * owes a reply this long after the burst's last inbound (i.e. healing
       * + recovery turns haven't produced anything user-visible), send ONE
       * short out-of-band "still on it" note. Tracked per burst via
       * sessions.last_fallback_ms: a burst gets at most one notice, and a
       * new inbound after the notice re-arms it. The real reply still flows
       * through the normal recovery path afterwards.
       */
      fallback_notice_enabled: z.boolean().default(true),
      /** How long a burst may sit unanswered before the notice fires. Keep
       *  comfortably above stale_threshold_seconds (and the claude turn
       *  timeout) so recovery gets a real shot at delivering the actual
       *  reply first — the notice is meant to be rare. */
      fallback_notice_after_minutes: z.number().int().positive().default(10),
      /** The notice text. Kept short and persona-neutral; sent verbatim. */
      fallback_notice_text: z.string().default("hit a snag getting back to you — still on it"),
    })
    .prefault({}),
  /**
   * Inbound watcher.
   *
   * chat.db is always the source of truth and its poll always runs, so this only
   * controls whether bridge events additionally wake that poll sooner. It used
   * to select between sources, and a push stream that went silent while looking
   * alive could then leave inbound unseen for as long as nobody noticed.
   *
   *   "auto" — poll plus bridge events. Sub-100ms inbound latency. Recommended.
   *   "fs"   — the poll alone: fs.watch on chat.db and chat.db-wal with a 200ms
   *            PRAGMA data_version backstop.
   *
   * "imsg" is accepted as a spelling of "auto", for configs written before the
   * push source stopped being a separate thing.
   */
  imessage_watcher: z
    .object({
      source: z.enum(["auto", "imsg", "fs"]).default("auto"),
    })
    .prefault({}),
  /**
   * How the bridge into Messages is kept alive.
   *
   * There is no transport to choose any more, so the old `path` (auto / bridge /
   * legacy / applescript) and its retry envelope are gone. Retries are bounded
   * inside the send itself and safe by construction, because every attempt
   * carries an idempotency key.
   *
   * What is worth tuning is how aggressively a wedged bridge is caught: the
   * injected code can hold the socket open and stop answering, and only a probe
   * with a deadline tells the difference between that and a quiet hour.
   */
  imessage_send: z
    .object({
      /** How often to prove Messages still answers. 0 disables probing. */
      health_interval_ms: z.number().int().nonnegative().default(30_000),
      /** How long a probe may take before it counts as missed. */
      health_timeout_ms: z.number().int().positive().default(5_000),
      /**
       * Refuse, in the injected code itself, every send that targets this
       * account's own address. Edmund drives its own iCloud account, so it
       * has no legitimate note-to-self traffic — anything landing there is a
       * misroute. On by default; the reactive verify-and-heal path stays as
       * the net for the window before a relaunch carries this to Messages.
       */
      block_self_sends: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * Cross-session message relay (`send_message` MCP tool). Lets a bot in
   * one session text a contact who has their own session, by routing the
   * message through the recipient's session. See docs/design/relay-plan.md.
   *
   *   "*"             — DM and group targets both allowed
   *   "dm_only"       — only DM targets
   *   "groupchat_only"— only group targets
   *   omitted         — relay disabled; tool returns an error if called
   */
  outbound: z
    .object({
      mode: z.enum(["*", "dm_only", "groupchat_only"]).optional(),
    })
    .default({}),
  /**
   * Whitelist for the IMCore-bridge "rich" iMessage actions. All of these
   * additionally require the bridge to be live (SIP disabled + `imsg launch`);
   * when it isn't, the tools simply aren't offered to the model. On top of
   * that, each action below must be individually enabled here.
   *
   * Defaults: the harmless / self-affecting / reversible ones are ON; anything
   * that changes a *shared* chat or another person's experience is OFF — turn
   * those on deliberately if you want them.
   */
  imessage_actions: z
    .object({
      /** Expressive send effects (confetti, lasers, slam, invisible ink, …) on outgoing messages. */
      effects: z.boolean().default(true),
      /** Bold subject-line header on outgoing messages. */
      subject_lines: z.boolean().default(true),
      /** Let the model edit its OWN recently-sent messages (iMessage's ~15 min window). */
      edit_messages: z.boolean().default(true),
      /** Let the model retract (unsend) its OWN recently-sent messages (~2 min window). */
      unsend_messages: z.boolean().default(true),
      /** Let the model delete a message from the local Messages history. Destructive — off by default. */
      delete_messages: z.boolean().default(false),
      /** Let the model rename a group chat. Affects everyone in the room — off by default. */
      rename_group: z.boolean().default(false),
      /** Let the model set/clear a group chat's photo. Off by default. */
      group_photo: z.boolean().default(false),
      /** Let the model add/remove participants or leave a group chat. Off by default. */
      manage_members: z.boolean().default(false),
      /** Let the model start a brand-new DM or group chat with arbitrary handles. Off by default. */
      create_chat: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * Extra MCP servers for the assistant's workers, beyond the ones the
   * harness builds itself. Workers run with --strict-mcp-config, so a server
   * added with `claude mcp add` never reaches them: it goes here instead.
   * Guests never get these. Bearer tokens in `headers` belong in the
   * gitignored config.toml, never config.example.toml; the generated
   * data/mcp*.json files that carry them are written mode 0600.
   */
  mcp_servers: z
    .record(
      z.string().regex(/^[A-Za-z0-9_-]+$/, "server names are letters, digits, _ and -"),
      z
        .object({
          type: z.enum(["http", "sse", "stdio"]).default("http"),
          url: z.string().url().optional(),
          headers: z.record(z.string(), z.string()).default({}),
          command: z.string().optional(),
          args: z.array(z.string()).default([]),
          env: z.record(z.string(), z.string()).default({}),
          /** Which sessions get it. Operator only by default: a remote server
           *  can often change things, and it cannot tell who is asking. Add
           *  "contact" to reach allowlisted people who are not the operator. */
          tiers: z.array(z.enum(["operator", "contact"])).default(["operator"]),
        })
        .refine((srv) => (srv.type === "stdio" ? Boolean(srv.command) : Boolean(srv.url)), {
          message: "an http or sse server needs url; a stdio server needs command",
        }),
    )
    .default({}),
  /**
   * Personal connections: a person hands the assistant the address of an MCP
   * server, signs in to it themselves on a page the assistant sends, and from
   * then on that one conversation can use it with that one person's login
   * (src/connections/). Unlike [mcp_servers], nothing here is shared: a
   * connection belongs to the DM it was made in and no other turn loads it.
   */
  connections: z
    .object({
      enabled: z.boolean().default(true),
      /** Whose DMs may connect a server. Guests never can. */
      tiers: z.array(z.enum(["operator", "contact"])).default(["operator", "contact"]),
      /** Each connection is a process beside every worker of that chat. */
      max_per_person: z.number().int().positive().default(8),
      /** Let a connection point at this machine or the local network. Off:
       *  an address someone texts in is otherwise a way to reach whatever
       *  listens privately here. */
      allow_private_hosts: z.boolean().default(false),
      /**
       * Credentials for servers that do not let a new app register itself
       * and only accept one they issued by hand, keyed by the server's host
       * ("mcp.example.com"). The redirect address to give them is
       * <[dashboard] external_url>/connect/callback. Real values belong in
       * the gitignored config.toml only.
       */
      clients: z
        .record(
          z.string(),
          z.object({
            client_id: z.string().min(1),
            client_secret: z.string().default(""),
            scope: z.string().optional(),
          }),
        )
        .default({}),
      /**
       * Services a person connects by texting an API key from their own
       * account, for ones whose sign-in lets in no app but their own (Hevy).
       * Keyed by the connection's name. Each connection starts its own copy
       * of `command` with the person's key in `key_env`, so the key goes to
       * that server and the service only. `env` is the same for everyone:
       * never a secret.
       */
      keyed: z
        .record(
          z.string().regex(/^[a-z0-9-]{1,20}$/, "names are lowercase letters, digits and -"),
          z.object({
            /** The service as a person says it: "Hevy". */
            label: z.string().min(1),
            command: z.string().min(1),
            args: z.array(z.string()).default([]),
            key_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
            env: z.record(z.string(), z.string()).default({}),
            /** Where they make a key, as the model tells them. */
            key_help: z.string().default(""),
            /** Hosts of the service's own sign-in MCP: connect_mcp sends those here. */
            hosts: z.array(z.string()).default([]),
            /** A GET that says whether a key is good, before anything is saved
             *  and when a call fails: 2xx yes, 401 or 403 no. */
            verify: z.object({ url: z.string().url(), header: z.string().min(1) }).optional(),
            /** Tools of the server's that are left out. */
            hide_tools: z.array(z.string()).default([]),
          }),
        )
        .default({}),
    })
    .prefault({}),
  /**
   * `[webchat]`: the conversation as a website, for people at a computer.
   * Off by default and inert when off. A person's texts and what they write
   * on the site are one conversation (src/webchat/).
   *
   * `origin` must be a hostname of its own. The portal's host also serves
   * pages the assistant builds, and a script in one of those would share an
   * origin with the conversation; the site refuses to start there.
   */
  webchat: z
    .object({
      enabled: z.boolean().default(false),
      /** The site's public address, e.g. "https://chat.example.com". */
      origin: z.string().default(""),
      /** Loopback port the site listens on (the tunnel's target). */
      port: z.number().int().positive().default(4750),
      /** Whose conversations may be opened there. Guests' never are. */
      tiers: z.array(z.enum(["operator", "contact"])).default(["operator", "contact"]),
      /** A group may have a link to a page of what he is doing for it. Anyone
       *  who has the link can look, for a week, and nothing can be done there. */
      groups: z.boolean().default(false),
      /** How long an unused sign-in link works. It works once. A link to a job
       *  carries one, and people come back to those hours later. */
      link_minutes: z.number().int().positive().max(1_440).default(1_440),
      /** A browser not used for this many days is signed out. */
      idle_days: z.number().int().positive().default(14),
      /** A browser is signed out after this many days whatever its use. */
      max_days: z.number().int().positive().default(90),
      max_upload_mb: z.number().int().positive().max(95).default(50),
      max_message_chars: z.number().int().positive().default(16_000),
      /** Text the person when a browser signs in to their conversation. */
      announce_sign_in: z.boolean().default(true),
      /** Puts his notes on the person, and the names of background tasks, in
       *  plain words for the site. Each is worded once. "" turns it off. */
      words_model: z.string().default("claude-haiku-5-5"),
    })
    .prefault({}),
  /**
   * `[topics]`: what each direct conversation has been about, sorted out of
   * its messages once it goes quiet (src/topics/). Edmund is shown an old one
   * when a message names it and reads them with `topics`; the website shows
   * them as a page. The first reading goes back 90 days.
   *
   * Off unless turned on, because the text of those conversations goes to a
   * model on OpenRouter ([keys].openrouter), on hosts that keep none of it.
   */
  topics: z
    .object({
      enabled: z.boolean().default(false),
      /** An OpenRouter name. It has to be cheap: this runs after every talk. */
      model: z.string().default("deepseek/deepseek-v4.1-flash-1214"),
    })
    .prefault({}),
  /**
   * Experimental: answer group messages that are for the assistant but don't
   * say his name. Code nominates a candidate (a swipe-reply to him, a word
   * close to his name, or a message soon after he spoke); Jev decides whether
   * it is for him; he decides whether to answer. Candidates' text and the
   * eight messages before them go to Jev through OpenRouter ([keys].openrouter).
   * "shadow" only records decisions in data/state/addressing.jsonl.
   */
  group_addressing: z
    .object({
      mode: z.enum(["off", "shadow", "on"]).default("off"),
      /** Decision models on OpenRouter, asked at once and averaged. Two from
       *  different makers miss different messages: together they beat every
       *  single model tried (docs/group-addressing.md). */
      models: z
        .array(z.string().min(1))
        .min(1)
        .default(["typesafe/jev-1.16", "google/gemini-decision-2"]),
      /** A message this soon after the assistant spoke is a candidate. */
      window_minutes: z.number().positive().default(10),
      /** Wake when the score, the average of "said to him" and "wants a
       *  reply" over the models, reaches this. Lower answers more messages. */
      wake_threshold: z.number().min(0).max(1).default(0.5),
      /** Expected wrong wakes allowed in one un-named streak (wakes soon after
       *  he spoke, since someone last named him or swipe-replied to him), each
       *  counted as 1 minus its measured rate. Stops a runaway of misfires
       *  without slowing a confident back-and-forth. */
      streak_budget: z.number().min(0).default(0.6),
      /** Each wake is a full turn; this bounds a misbehaving day. */
      max_wakes_per_group_per_day: z.number().int().positive().default(20),
    })
    .prefault({}),
  /**
   * Joining in on a live group conversation nobody brought him into. Not an
   * answer to anything (that is `group_addressing`) and not outreach on a
   * schedule (that is `brown_nose`): it shares no setting with either.
   */
  chip_in: z
    .object({
      /** "shadow" records what it would have done and wakes nobody. */
      mode: z.enum(["off", "shadow", "on"]).default("off"),
      /** Chat guids, or "*" for every group he answers in. Only these are ever
       *  looked at or sent to a model. */
      groups: z.array(z.string()).default(["*"]),
      /** Decision models on OpenRouter, asked at once and averaged. */
      models: z
        .array(z.string().min(1))
        .min(1)
        .default(["typesafe/jev-1.16", "google/gemini-decision-2"]),
      /** He waits for this much quiet before judging the moment, so he never
       *  talks over somebody mid-thought. */
      pause_seconds: z.number().positive().default(8),
      /** How good a moment has to score, 0 to 1. 0 leaves it to him: against
       *  43 moments where somebody picked his line or no response, the score
       *  told the two apart no better than chance (docs/chip-in.md). */
      threshold: z.number().min(0).max(1).default(0),
      max_per_group_per_day: z.number().int().positive().default(3),
      /** Doubles each time one of his gets nothing back. */
      min_minutes_between: z.number().positive().default(90),
    })
    .prefault({}),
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
  /**
   * Semantic recall — embedding index over iMessage history (+ optional
   * artifacts) for fuzzy/paraphrase recall. Backs the `semantic_search`
   * MCP tool. Independent of the substring-based `search_history`.
   *
   * Defaults: enabled, OpenAI text-embedding-3-small (1536-dim). To keep
   * iMessage off the wire entirely, point `provider` at a local Ollama
   * endpoint via `provider = "ollama"` + `endpoint`.
   *
   * Scope rules enforced at tool boundary: default scope is "this-chat".
   * Cross-chat queries require explicit scope= argument from the model
   * (the persona is taught the cross-boundary rule).
   */
  memory_recall: z
    .object({
      enabled: z.boolean().default(true),
      provider: z.enum(["openai", "ollama", "transformers", "none"]).default("transformers"),
      /** Model id passed through to the provider. For transformers use a
       *  HuggingFace repo id. Default is bge-small-en-v1.5: same dims/
       *  speed as MiniLM-L6 but ~10 points better retrieval nDCG and a
       *  512-token window; the provider applies its query-side prefix +
       *  CLS pooling automatically (see embed-provider.ts familyFor). */
      model: z.string().default("Xenova/bge-small-en-v1.5"),
      /** Embedding vector dimensionality. Must match the model. */
      dim: z.number().int().positive().default(384),
      /** Ollama HTTP endpoint when provider = "ollama". */
      ollama_endpoint: z.string().default("http://127.0.0.1:11434"),
      /** How many texts to embed in one provider call. Higher = better
       *  CPU/GPU utilization, more memory per call. 128 is a good
       *  middle for MiniLM on a Mac mini. */
      batch_size: z.number().int().positive().default(128),
      /** Max rows fetched from chat.db per indexer tick. Higher =
       *  better throughput during backfill, lower = less RAM spike. */
      chunk_size: z.number().int().positive().default(2000),
      /** When set, fire the next tick immediately after one that
       *  returned ≥ this many newly-indexed rows. Lets the indexer
       *  chew through a fresh backfill at full speed without waiting
       *  the 60s interval. Set to 0 to disable adaptive ticking. */
      adaptive_retick_threshold: z.number().int().nonnegative().default(64),
      /** Index file path relative to data_dir. */
      index_db: z.string().default("recall.sqlite"),
      /** Max characters per indexed text. Long messages get truncated. */
      max_chars: z.number().int().positive().default(4000),
      /** Min characters to bother indexing. Filter out tapbacks/reactions. */
      min_chars: z.number().int().positive().default(8),
      /** Backfill ceiling: don't index messages older than this many days
       *  on first boot. 0 = no limit. */
      backfill_days: z.number().int().nonnegative().default(365),
      /** Run a backfill pass on boot. Off in tests. */
      backfill_on_boot: z.boolean().default(true),
      /** Auto-recall: when an inbound message arrives, embed it and
       *  inject the top-N semantically similar past messages into the
       *  envelope as a "Relevant past messages" block. Saves the model
       *  from having to call `semantic_search` for the common case. */
      auto_recall_enabled: z.boolean().default(true),
      /** How many similar past messages to surface. */
      auto_recall_limit: z.number().int().positive().default(10),
      /**
       * Minimum cosine score to include a hit.
       *
       * Calibrate this against the model actually in use — the scale is not
       * comparable across embedding families. bge-small-en-v1.5 is anisotropic:
       * measured on this index, pure nonsense ("xylophone quarantine bicycle
       * tungsten") still tops out at 0.639, while genuinely relevant queries
       * reach 0.759 to 0.834. So a floor of 0.2 or 0.3 — sensible for a model
       * whose unrelated pairs sit near zero, which is where these defaults came
       * from — admits literally everything.
       *
       * 0.70 clears the nonsense band and keeps real matches. It cannot do more
       * than that: a content-free greeting scores 0.761, higher than a relevant
       * question, so no floor separates those two. That is handled before
       * scoring, by declining to search a message with no subject
       * (see memory/query-intent.ts).
       */
      auto_recall_min_score: z.number().min(-1).max(1).default(0.7),
      /** Fallback only: skip messages from the last N hours when nothing
       *  says where the model's verbatim sight begins. A group turn's shown
       *  thread, a cold start's history, or a warm conversation's last
       *  compaction (or start) sets that edge instead; see recallSightSince
       *  in boot/wire-recall.ts. */
      auto_recall_window_hours: z.number().int().nonnegative().default(24),
      /** Where "recent" ends and "deep" begins, in days from now.
       *  Hits older than this are shown as a separate "deep memory"
       *  envelope block, not interleaved with recent matches. */
      auto_recall_deep_split_days: z.number().int().positive().default(30),
      /** How many deep-memory hits to surface (older history). */
      auto_recall_deep_limit: z.number().int().nonnegative().default(10),
      /** Recency-boost half-life in days. Score for a hit `t` days old
       *  is `cosine * (1 + boost * exp(-t / half_life))`. Small =
       *  steep falloff; only the very recent gets boosted. */
      auto_recall_recency_half_life_days: z.number().positive().default(14),
      /** Strength of the recency boost. 0 = pure cosine; 1 = newest
       *  message gets up to 2× the score of a same-cosine older one. */
      auto_recall_recency_boost: z.number().min(0).max(5).default(1.0),
      /** Group chats only: number of hits scoped to the current
       *  inbound sender within this chat, rendered as a separate
       *  envelope block ("what <sender> has said before in this
       *  chat"). 0 disables the block. */
      auto_recall_sender_limit: z.number().int().nonnegative().default(6),
      /** MMR (maximal marginal relevance) lambda for diversity in the
       *  returned hit list. 1.0 = pure relevance (may return 10 near-
       *  duplicates that all look like the query); lower values
       *  diversify. 0.7 is a reasonable default: still prioritizes
       *  relevance but cuts the obvious clones. */
      auto_recall_mmr_lambda: z.number().min(0).max(1).default(0.7),
      /** Hard de-duplication threshold. Hits whose pairwise cosine
       *  with an already-picked hit exceeds this drop out of the
       *  results entirely. Same wording with a typo → identical
       *  vector → near-1 cosine → 0.95 drops it. Set above 1 to
       *  disable. */
      auto_recall_dedup_threshold: z.number().min(-1).max(2).default(0.95),
      /** Boost for hits older than the model's compact boundary. When
       *  set, messages older than `last_compact_at_ms` (i.e. outside
       *  the model's directly-readable context, available only via
       *  the compaction summary) get a multiplicative bonus to their
       *  rank score. 1.0 ≈ up to 2× the equivalent post-compact hit.
       *  0 = disabled. */
      auto_recall_outside_context_boost: z.number().min(0).max(5).default(1.5),
      /**
       * Suggest a skill in the envelope when the inbound semantically matches
       * one. OFF, because it was measured and it does not work yet.
       *
       * Against seven realistic probes with the configured embedder
       * (Xenova/bge-small-en-v1.5, 384d, hybrid dense+BM25), only 2 of 5 real
       * intents matched the right skill, and the errors were CONFIDENT:
       *
       *   "shareable page for this report"  -> summarize   (want instant-share)
       *   "is it going to storm tonight"    -> reminders   (want radaromega)
       *   "text my roommate, sound like me" -> reminders   (want ghostwrite-*)
       *   "thanks!"                         -> gifgrep     (want nothing)
       *
       * Neither an absolute threshold nor a first-to-second margin separates
       * right from wrong: a wrong hit scored 0.713 while a right one scored
       * 0.659, and a right hit had a 0.015 margin while a wrong one had
       * 0.129. Sending the model to read the wrong 3k-token playbook is worse
       * than the gap this was meant to close.
       *
       * The indexing and the envelope block are kept and tested, so this is
       * one flag away once the retrieval is good enough — a stronger embedder,
       * or authored "use this when…" trigger text per skill rather than
       * matching against a description written for a human to read.
       */
      suggest_skills: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * Smart mirror — a Raspberry Pi behind a one-way mirror running the
   * constellation "mirror" variant. The daemon connects OUT to the Pi's
   * mirror bridge WebSocket; voice turns run through a dedicated
   * `mirror:pi-4` session; widget state is durable here in mirror.db and
   * pushed to the Pi on every (re)connect. All keys/intelligence stay on
   * this Mac — the Pi is only a display + microphone.
   */
  /** `[mirror]` — owned by integrations/mirror/config.ts. */
  mirror: z.unknown().optional(),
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
  /**
   * The search engines `web_search` offers besides Brave ([keys].brave), none
   * with a search fee. Two are run by a CLI on its own sign-in: the model
   * named only presses the button, the results are the engine's own, and an
   * empty name leaves the engine out.
   */
  web_search: z
    .object({
      /** OpenAI's search, through Codex. A small gpt-* model finds what the
       *  large one does (6 searches, 2026-12-30), at an eightieth of the plan's rate. */
      openai_model: z.string().default(""),
      /** Claude's own web search, through Claude Code. */
      claude_model: z.string().default("claude-haiku-5-5"),
      /** DuckDuckGo, opened in this Mac's own hidden browser. No key and no plan. */
      duckduckgo: z.boolean().default(false),
    })
    .prefault({}),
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
  /**
   * Integrations (plugins). The harness core is complete without any of them;
   * each lives in its own package under `integrations/<name>/` with a
   * `manifest.yaml` declaring its tools, instructions, access rules, and
   * daemon runtime.
   *
   * `config_file` points at the operator-owned store that says which installed
   * integrations this deployment actually runs. Per-integration settings stay
   * in their own `config.toml` sections (e.g. [mirror], [printer]) — the YAML
   * governs presence and access, not tuning.
   */
  integrations: z
    .object({
      enabled: z.boolean().default(true),
      /** Directory scanned for integration packages, relative to repo root. */
      dir: z.string().default("./integrations"),
      /** Operator store of which integrations run here + access overrides. */
      config_file: z.string().default("./integrations/integrations-config.yaml"),
    })
    .prefault({}),
  /**
   * Screen control (src/mcp/computer-use), for the operator and every
   * allowlisted contact; guests never get it. Off by default. The app lists
   * stand in for the approval dialog Claude Code shows a person: request_access
   * grants exactly these, by display name or bundle id. Every action is
   * checked by Jev through OpenRouter ([keys].openrouter) before it runs. The
   * process that launches the daemon also needs Screen Recording and
   * Accessibility in System Settings.
   */
  computer_use: z
    .object({
      enabled: z.boolean().default(false),
      /** Apps the operator's own sessions may be granted. */
      apps: z.array(z.string()).default([]),
      /**
       * Apps everyone else may be granted. Messages and Notes are scoped: a
       * contact acts only in the conversation they asked from and on their
       * own household's list, and their screenshots black out the rest.
       */
      contact_apps: z
        .array(z.string())
        .default(["Messages", "Notes", "Maps", "Calculator", "Weather", "Clock", "Dictionary"]),
      /** Allow the operator the clipboardRead and clipboardWrite grants. */
      clipboard: z.boolean().default(false),
      /** Allow the operator quit, switch-app and similar system-wide combos. */
      system_key_combos: z.boolean().default(false),
      /**
       * The Jev safety check on every action. "enforce" refuses flagged
       * actions. "shadow" only records verdicts, and serves operator
       * sessions alone, since nothing is being refused.
       */
      classifier: z.enum(["enforce", "shadow"]).default("enforce"),
      classifier_model: z.string().default("typesafe/jev-1.13"),
      /** Refuse when any harm's probability reaches this. */
      classifier_threshold: z.number().min(0).max(1).default(0.5),
    })
    .prefault({}),
  instant_share: z
    .object({
      /** Admin password for the share server's /admin panel. Injected into the
       *  server env as INSTANT_SHARE_ADMIN_PASSWORD. Blank = admin login
       *  disabled. Keep the real value in the gitignored config.toml only. */
      admin_password: z.string().default(""),
      /** Default tunnel lifetime (minutes) for share.sh. */
      expire_minutes: z.number().int().positive().default(120),
    })
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;
export type Contact = z.infer<typeof ContactSchema>;

function expandHome(p: string): string {
  return p.startsWith("~") ? resolve(homedir(), p.slice(2)) : resolve(p);
}

export function loadConfig(path = "./config.toml"): Config {
  const resolved = resolve(path);
  if (!existsSync(resolved)) {
    throw new Error(`config not found at ${resolved} — copy config.example.toml to config.toml`);
  }
  const raw = parseToml(readFileSync(resolved, "utf8")) as unknown;
  const parsed = ConfigSchema.parse(raw);
  // Relative paths resolve against the config file's folder, never the
  // working directory: a tool process runs in its chat's sandbox, so `./data`
  // read from there named a folder inside the sandbox. Generated media were
  // indexed into nine throwaway recall files there, and tool-side
  // transcription never found the local model (2026-12-05).
  parsed.paths.chat_db = resolveConfigPath(parsed.paths.chat_db, dirname(resolved));
  parsed.paths.data_dir = resolveConfigPath(parsed.paths.data_dir, dirname(resolved));
  validateGuestCampaignContexts(parsed, dirname(resolved));
  checkPromptSections(parsed);
  parsed.claude.plugin_dirs = resolvePluginDirs(parsed.claude.plugin_dirs, dirname(resolved));
  return parsed;
}

/** A path from the config file, absolute: `~` is home, anything else
 *  relative is taken from the config file's folder. */
export function resolveConfigPath(p: string, baseDir: string): string {
  return p.startsWith("~") ? expandHome(p) : resolve(baseDir, p);
}

/**
 * Absolute plugin directories, checked at boot: a typo here would otherwise
 * surface as every Claude turn failing, or a plugin silently missing.
 */
export function resolvePluginDirs(dirs: string[], baseDir: string): string[] {
  return dirs.map((dir) => {
    const abs = dir.startsWith("~") ? expandHome(dir) : resolve(baseDir, dir);
    if (!existsSync(join(abs, ".claude-plugin", "plugin.json"))) {
      throw new Error(`[claude] plugin_dirs: no .claude-plugin/plugin.json in ${abs}`);
    }
    return abs;
  });
}

/**
 * Fail the boot, not the first guest turn: every campaign's context file must
 * exist and be readable at load time. Relative paths resolve against the
 * config file's directory — NOT cwd, which for MCP subprocesses is the
 * per-session sandbox — and are rewritten absolute so every later reader
 * agrees on the file. Separate from the zod schema so tests can build
 * configs without touching the filesystem; loadConfig always runs it.
 */
export function validateGuestCampaignContexts(config: Config, baseDir: string): void {
  for (const c of config.guest_campaigns) {
    const contextPath = c.context.startsWith("~")
      ? expandHome(c.context)
      : resolve(baseDir, c.context);
    try {
      readFileSync(contextPath, "utf8");
    } catch (err) {
      throw new Error(
        `guest campaign "${c.label}": context file ${contextPath} is not readable (${(err as Error).message})`,
      );
    }
    c.context = contextPath;
  }
}

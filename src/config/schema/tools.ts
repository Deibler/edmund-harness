import { z } from "zod";

/** What Edmund's tools reach, and the keys and accounts they use. */
export const tools = {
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
  triggers: z
    .object({
      /** Model-authored data triggers (URL/app_js probes + predicates),
       *  evaluated by the daemon; fire = one-shot cron into the session. */
      enabled: z.boolean().default(true),
      /** Watcher loop tick; each trigger also has its own check interval. */
      tick_seconds: z.number().int().positive().default(60),
    })
    .prefault({}),
  /**
   * `[shelf]` — permanent links for what Edmund hands people (src/shelf/).
   * `origin` is the public base the kitchen host's named tunnel serves, e.g.
   * "https://kitchen.example.com"; files are served at <origin>/shelf/<token>/.
   * Empty = no shelf: the `shelve` tool says so instead of returning a link.
   */
  shelf: z.object({ origin: z.string().default("") }).default({ origin: "" }),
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
};

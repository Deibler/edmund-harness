import { z } from "zod";
import { MODEL_EFFORTS } from "./models.ts";

/** The ways in besides iMessage. */
export const channels = {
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
};

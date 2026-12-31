import { z } from "zod";

/** How a conversation runs: when Edmund answers, how messages come and go, and what heals it. */
export const conversation = {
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
};

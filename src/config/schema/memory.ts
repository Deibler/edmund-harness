import { z } from "zod";

/** What is recalled of earlier conversations. */
export const memory = {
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
};

# Configuration reference

`config.toml` is read once at daemon start (the dashboard re-reads it with a
short cache). Copy `config.example.toml` to get every section with comments.
Values below are the schema defaults from `src/config/schema/`; where the
example file ships a different value, the example wins on a fresh install and
is noted.

Paths under `[paths]` expand `~`. Guest campaign context files must exist at
boot or the daemon refuses to start. Unknown keys are ignored.

Sections marked *opaque* belong to an integration. Core does not validate
them; the integration's own `config.ts` does, and if the integration is
deleted the section is simply unused.

## How the file is laid out

Both `config.toml` and `config.example.toml` are grouped by how often each
part changes (measured from dashboard save backups, agent edits and the
example's history), each section with a one-line note:

1. **The knobs that get turned**: `[claude]` models and effort, `[brown_nose]`,
   `[group_addressing]`, `[chip_in]`, `[people_maintainer]`, guest access and campaigns,
   `[computer_use]`, `[imessage_actions]`, `[mcp_servers]`.
2. **Features and services**: integrations, the printer, kitchen, shelf,
   mirror, SMS, the dashboard, generation providers and credits.
3. **People and access**: owner, own handles, names, contacts, alerts,
   `[security]`, allowlists, outbound.
4. **Secrets**: `[keys]`.
5. **Leave alone unless discussed**: `[claude.auto_compact]`, `[claude.pool]`,
   `[behavior]`, `[memory_recall]`, the send and watch plumbing, recovery,
   resource limits, paths and the rest. Each was set against a measured
   problem.

The order lives in `src/config/layout.ts`. `edmund config tidy` lays an
existing `config.toml` out this way (with a backup, refusing if any value
would change), and the dashboard's Settings page saves in the same layout.
Comments written inside a section are not kept by a dashboard save; notes in
the block at the top of the file are. A test fails if a new schema section is
not given a place, or if the example's order drifts.

`config.example.toml` shows every key there is, each under its section, with
its default where it is commented out; `tests/config-keys.test.ts` holds it to
the schema. The tables here explain the ones worth explaining. A key in your
`config.toml` that nothing reads (a misspelling, or the wrong section) does not
stop a start: the daemon names it in the log, `config.toml sets keys nothing
reads`.

## Who talks and who answers

### `[self]`

| Key | Default | Meaning |
|---|---|---|
| `handles` | `[]` | Addresses of the account the assistant sends from. Inbound from these is ignored so it never answers itself |

### `[allowlist]`

| Key | Default | Meaning |
|---|---|---|
| `dm` | `[]` | Who may DM. Empty admits nobody unless `[security].open_dm_allowlist` is on |
| `blocked` | `[]` | People for whom everything is off: no answer on any line or in a group, nothing sent, jobs held, calls refused, pages and links closed. It beats `dm`, an open list and a guest key. Nothing is deleted, and taking the line out restores it all; neither needs a restart. One handle covers everybody's others listed under `[[contacts]]`. See [operations](operations.md#blocking-somebody) |
| `groups` | `[]` | Chat GUIDs of groups it may speak in. Empty registers none unless `[security].open_group_allowlist` is on |

### `[security]`

The trust decisions, in one place. Defaults are the safe choice for a new
install. Each line is one you may want to loosen, and each loosening is
visible in the file rather than implied by an empty list.

| Key | Default | Meaning |
|---|---|---|
| `model_host_access` | `sandboxed` | `sandboxed`: the model's built in shell and filesystem tools are disallowed for every session, Codex keeps its own sandbox, and model authored scripts (data trigger predicates, refresh scripts) do not run. `full`: bypass permissions for Claude Code, sandbox and approvals off for Codex; the model can do anything your account can |
| `contact_tier` | `contact` | What an allowlisted handle that is not an operator gets. `contact`: this conversation only, no messaging other people, no contact list, no cross chat recall, no writes to the global self memory, no publishing or installing skills. `operator`: everything |
| `operator_handles` | `[]` | Who is the operator. Empty falls back to `[alerts].operator_handle` |
| `open_dm_allowlist` | `false` | With `[allowlist].dm` empty, admit everyone who can reach the number |
| `open_group_allowlist` | `false` | With `[allowlist].groups` empty, answer in any group that mentions the assistant |

Groups are always the contact tier under `contact`, because the sender of a
group message is not known inside tool processes. The operator's own
surfaces (mirror, sub-agents) are always the operator tier.

### `[identity]`

| Key | Default | Meaning |
|---|---|---|
| `names` | `["claude"]` | How it is addressed in groups. `IDENTITY.md` should use one of these |

### `[owner]`

| Key | Default | Meaning |
|---|---|---|
| `name` | `""` | The operator's name, used in the prompt as "an AI that <name> built". Blank falls back to "your operator" |

### `[[contacts]]`

Repeatable. `name` (optional) and `handles` (at least one). Merges a person's
phone and email into a single session.

### `[audiences]`

Lists of people, named once, for settings that say who something is for:
`household = ["+15557654321", "friend@icloud.com"]`. A name is lower case. An
entry is one of these:

| Entry | Who |
|---|---|
| `"+15557654321"`, `"friend@icloud.com"` | That person, by any handle listed for them under `[[contacts]]`. A number needs its country code. A person's name is refused: two people can share one |
| a group chat GUID | That group, whoever is in it |
| `"operator"` | The `[security]` operator handles |
| `"everyone"` | Every conversation except a guest's |
| `"mirror"` | The smart mirror |

### `[[prompt_sections]]`

Repeatable. Parts of the system prompt that are for some people only. To add
one, write the file and add the block; there is no code to change.

| Key | Default | Meaning |
|---|---|---|
| `title` | required | The section's heading in the prompt. Unique |
| `file` | required | A `.md` file directly in `persona/` |
| `audience` | `[]` | Who gets it: names from `[audiences]`, or the entries above written out. Empty is nobody |
| `reference` | none | A longer file in `persona/` that stays out of the prompt. The section says it exists, and the same audience can have the assistant open it with `read_section_details` |

With none written, there is one: `HOME.md`, titled Home, for the operator.
Writing any replaces that one.

A group chat gets a section when everyone in the group is in the audience, and
loses it when someone who is not joins. Guests never get one. An audience
nobody defined stops the config from loading. Editing a section's file takes
effect as persona edits do; changing who it is for takes a restart.

This decides what the prompt says. It does not lock the file: under
`model_host_access = "full"` a conversation with the shell can read anything on
the Mac. See [security.md](security.md).

### `[guest_access]` and `[[guest_campaigns]]`

Off by default. See [recovery.md](recovery.md) for what a guest can do.

| Key | Default | Meaning |
|---|---|---|
| `guest_access.enabled` | `false` | Admit senders who are not allowlisted, by key or by vouching |
| `key` | required | At least 8 characters, matched case insensitively, unique |
| `label` | required | Used in operator alerts |
| `context` | required | Markdown file appended to the guest's system prompt; `campaigns/example.md` is the template |
| `expires` | none | ISO date after which the key is inert and replies stop |
| `max_spend_usd` | none | Lifetime cap through the spend ledger |
| `max_messages_per_day` | none | Daily cap |
| `loadout` | `"guest"` | `"guest"`: the reduced guest tool surface. `"allowlisted"`: the tools an allowlisted DM gets under `[security]` (`contact_tier`, `model_host_access`), browser included. Expiry, caps and the campaign context still apply |

### `[mcp_servers]`

MCP servers the assistant's workers load besides the ones the harness builds
(its own tools, RadarOmega, screen control, the browser). Workers run with
`--strict-mcp-config`, so a server added with `claude mcp add` reaches your
own Claude Code sessions but never theirs. Declare it here instead, one table
per server: `[mcp_servers.<name>]`.

| Key | Default | Meaning |
|---|---|---|
| `type` | `"http"` | `"http"`, `"sse"` or `"stdio"` |
| `url` | none | Required for `http` and `sse` |
| `headers` | `{}` | Sent with every request, for example `{ Authorization = "Bearer …" }` |
| `command`, `args`, `env` | none, `[]`, `{}` | For `stdio`: the process to start |
| `tiers` | `["operator"]` | Which sessions get it. Add `"contact"` to reach allowlisted people who are not the operator |

Guests never get these servers. A name the harness uses itself
(`edmund-harness`, `radaromega`, `computer`, `chrome-devtools`,
`ghost`, and Claude Code's reserved `computer-use`) is refused with a warning.
Tokens belong in `config.toml`, never the example file. The generated
`data/mcp*.json` files that carry them are written with mode 0600. Changes
take effect at the next daemon start.

### `[group_addressing]`

Off by default. Lets a classifier wake the assistant for a group message that
is for him but doesn't say his name. The approach and the measurements behind
each default are in [group-addressing.md](group-addressing.md).

| Key | Default | Meaning |
|---|---|---|
| `mode` | `"off"` | `"off"`, `"shadow"` (record decisions in `data/state/addressing.jsonl`, wake nobody) or `"on"` |
| `models` | `["typesafe/jev-1.16", "google/gemini-decision-2"]` | The decision models, through OpenRouter (`[keys].openrouter`), asked at once and averaged. Each needs an endpoint that keeps nothing it is sent |
| `window_minutes` | `10` | A message this soon after he spoke is a candidate |
| `wake_threshold` | `0.5` | Wake when the score reaches this: the average of "said to him" and "wants a reply" over the models. Lower answers more messages |
| (fixed) | 0.8 | The bar instead, when one of several models gives no answer |
| (fixed) | 60 min | A message after his own question (fewer than three others since) is a candidate too |
| `streak_budget` | `0.6` | Expected wrong wakes allowed in one run of wakes since someone last named him or swipe-replied to him |
| `max_wakes_per_group_per_day` | `20` | Each wake is a full turn; this bounds a bad day |

### `[chip_in]`

Off by default. Lets him join a live group conversation nobody brought him
into. How a moment is chosen, and how to tune it on your own groups:
[chip-in.md](chip-in.md).

| Key | Default | Meaning |
|---|---|---|
| `mode` | `"off"` | `"off"`, `"shadow"` (record in `data/state/chip-in.jsonl`, say nothing) or `"on"` |
| `groups` | `["*"]` | `"*"` is every group he answers in. Chat guids limit it to those: nothing else is looked at or sent to a model |
| `models` | `["typesafe/jev-1.16", "google/gemini-decision-2"]` | Decision models, asked at once and averaged. All of them have to answer |
| `threshold` | `0` | How good a moment has to score, 0 to 1. `0` leaves it to him, see [chip-in.md](chip-in.md) |
| `pause_seconds` | `8` | Quiet he waits for before judging |
| `max_per_group_per_day` | `3` | Over the last 24 hours |
| `min_minutes_between` | `90` | Doubles for each remark in a row that got nothing back |

## The model

### `[claude]`

Applies to both providers despite the name.

| Key | Default | Meaning |
|---|---|---|
| `model` | `claude-opus-4-8[1m]` | `gpt-*`, `o*`, `chatgpt-*`, `codex-*` select Codex CLI; anything else selects Claude Code |
| `timeout_seconds` | `180` | Per turn |
| `effort` | `high` | `low`, `medium`, `high`, `xhigh`, `max` |
| `agent_model` | `claude-sonnet-5` | Model for detached sub-agents |
| `agent_effort` | unset | Effort for sub-agents |
| `agent_max_running` | `8` | Sub-agents running at once, over all conversations. More wait in line and start by themselves |
| `background_effort` | unset | Effort for satellite one-shots (maintainer, consolidation, ghost, judge, curator). Unset = no flag, the model's CLI default. Never inherits `effort` |

### `[claude.pool]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Keep one resident worker process per active session |
| `max_workers` | `6` | Resident processes before eviction |
| `idle_evict_ms` | `600000` | Evict a worker idle this long |

### `[claude.auto_compact]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Compact when measured context crosses the threshold |
| `threshold_tokens` | `800000` | Measured from the provider's own token counts. See [costs.md](costs.md) before raising it |

### `[codex]`

Codex only overrides. `effort` and `threshold_tokens` fall back to `[claude]`.
Leave `context_window_tokens` unset and Codex uses its own figure for the model.

| Key | Meaning |
|---|---|
| `effort` | Codex effort |
| `context_window_tokens` | Explicit window |
| `threshold_tokens` | Re-anchor threshold: the thread id is dropped and the next turn starts cold |

## Behaviour

### `[behavior]`

| Key | Default | Meaning |
|---|---|---|
| `chunk_chars` | `1800` | Reply chunk size; code fences stay intact |
| `debounce_ms` | `1500` | Idle window before a batch is flushed |
| `debounce_max_ms` | `10000` | Hard cap on the window |
| `attachment_debounce_ms` | `600` | Window after a captioned attachment |
| `bare_attachment_debounce_ms` | `4000` | Window after an attachment with no text |
| `voice_debounce_ms` | `250` | Window after a voice memo |
| `coalesce_pending` | `true` | Re-run a turn with messages that arrived mid turn |
| `liveness_typing_seconds` | `15` | Show typing after this long with no output |
| `durable_pending_ack` | `true` | Write the inbound ack before advancing the cursor |
| `reply_threading` | `true` | Reply to the message that was answered |
| `history_messages` | `20` | History rows on a cold start |
| `history_always` | `false` | Include history on every turn, not just cold starts |
| `participant_roster` | `true` | List participants in group envelopes |
| `session_idle_hours` | `72` | Idle longer than this is a cold start |
| `transcribe_inbound_audio` | `true` | Speech to text on voice memos |
| `auto_typing` | `true` | Typing indicator while the model works |
| `thread_break_minutes` | `30` | Gap that segments history |
| `topic_shift_minutes` | `5` | Gap that marks a topic shift |
| `history_max_per_segment` | `30` | Rows per segment |
| `history_candidate_window` | `80` | Rows considered when building segments |
| `separate_group_prompts` | `true` | Groups get their own venue prompt |
| `auto_catchup_threshold` | `25` | Unanswered rows that trigger a catch-up summary |
| `catchup_on_boot` | `true` | Answer the backlog before the live watcher starts |
| `catchup_concurrency` | `3` | Sessions caught up at once |

### `[imessage_watcher]`

| Key | Default | Meaning |
|---|---|---|
| `source` | `auto` | `auto` or `fs`. `imsg` is accepted as an alias for `auto` |

### `[imessage_send]`

There is one transport, the injected bridge. Older versions had a `path` knob;
it no longer exists.

| Key | Default | Meaning |
|---|---|---|
| `health_interval_ms` | `30000` | Liveness probe interval, 0 disables |
| `health_timeout_ms` | `5000` | Probe timeout |
| `block_self_sends` | `true` | Refuse in process to send to the account's own handles |

### `[imessage_actions]`

Which rich actions the model may use. On by default: `effects`,
`subject_lines`, `edit_messages`, `unsend_messages`. Off by default:
`delete_messages`, `rename_group`, `group_photo`, `manage_members`,
`create_chat`.

### `[outbound]`

| Key | Default | Meaning |
|---|---|---|
| `mode` | unset | `*`, `dm_only` or `groupchat_only` for the cross session relay. Unset disables it |

### `[paths]`

| Key | Default | Meaning |
|---|---|---|
| `chat_db` | `~/Library/Messages/chat.db` | The message store |
| `data_dir` | `./data` | State: databases, generated configs, secrets and each feature's files. Relative to the repo; the CLI pins the working directory |
| `logs_dir` | `./logs` | Every log: the operational log, the channels, and what launchd captures |

### `[resources]`

| Key | Default | Meaning |
|---|---|---|
| `memory_soft_mb` | `4096` | Above this, flush workers and trim embedding workers |
| `memory_hard_mb` | `7168` | Above this, restart if allowed. Counts only what a restart gives back, so not helpers and background jobs |
| `sample_seconds` | `15` | Sampling interval |
| `sustained_samples` | `3` | Samples over a limit before acting |
| `restart_on_hard_limit` | `true` | SIGTERM self at the hard limit |

### `[watch]`

The security watch: what it does and how to answer it is in [watch.md](watch.md).

| Key | Default | Meaning |
|---|---|---|
| `mode` | `"observe"` | `off`, `observe` (record, judge, alert; stop nothing) or `enforce` (hold what cannot be undone, refuse and contain what is judged serious) |
| `judge_model` | `"claude-haiku-5-5"` | The model that reviews a tripped call |
| `hold_seconds` | `6` | How long a held call waits for a verdict before it is let through, flagged |
| `max_share_days` | `30` | A share expires within this unless the operator allowed that folder longer |

### `[logs]`

Where the files are and what each channel holds is in [operations](operations.md#logs).

| Key | Default | Meaning |
|---|---|---|
| `retention_days` | `30` | Days a channel file or a rotated day of `daemon.log` is kept |
| `compress_after_days` | `2` | Days a file stays plain text before it is gzipped |
| `max_total_mb` | `2048` | Cap on `logs/` (the archive excluded); oldest days go first |
| `capture_max_mb` | `20` | A log launchd or a tunnel appends to is archived and emptied past this size |
| `resource_sample_seconds` | `60` | How often memory, CPU, GPU, disk and the process tree are recorded; `0` turns it off |

## Memory

### `[memory_recall]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Build and query the recall index |
| `provider` | `transformers` | `transformers` (local), `openai`, `ollama`, `none` |
| `model` | `Xenova/bge-small-en-v1.5` | Embedding model. The example ships `Xenova/all-MiniLM-L6-v2` |
| `dim` | `384` | Vector size |
| `ollama_endpoint` | `http://127.0.0.1:11434` | For the Ollama provider |
| `batch_size` | `128` | Rows embedded per batch |
| `chunk_size` | `2000` | Characters per chunk |
| `index_db` | `recall.sqlite` | File under `data_dir/db` |
| `max_chars`, `min_chars` | `4000`, `8` | Row length bounds |
| `backfill_days` | `365` | How far back to index at first boot |
| `backfill_on_boot` | `true` | |
| `auto_recall_enabled` | `true` | Search before each turn |
| `auto_recall_limit` | `10` | Recent hits |
| `auto_recall_min_score` | `0.7` | Similarity floor. The example ships `0.2`, which the schema comment notes admits nearly everything with the default model |
| `auto_recall_window_hours` | `24` | Hits inside this window are already in history and skipped |
| `auto_recall_deep_split_days` | `30` | Older than this counts as deep history |
| `auto_recall_deep_limit` | `10` | Deep hits |
| `auto_recall_recency_half_life_days` | `14` | Recency boost half life |
| `auto_recall_recency_boost` | `1.0` | |
| `auto_recall_sender_limit` | `6` | Sender in other chats, groups only |
| `auto_recall_mmr_lambda` | `0.7` | Diversity versus relevance |
| `auto_recall_dedup_threshold` | `0.95` | Near duplicate cutoff |
| `auto_recall_outside_context_boost` | `1.5` | Boost for rows the model can no longer see after a compaction |
| `suggest_skills` | `false` | Suggest a skill in the envelope from recall. Off because the embedder matched two of five intents and was confidently wrong |

### `[people_maintainer]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Append observations after replies. The example ships `false` |
| `model` | `claude-haiku-4-5` | The example ships `claude-sonnet-5` |
| `min_interval_minutes` | `15` | Per session floor |
| `recent_messages` | `30` | Messages the maintainer sees |
| `dry_run` | `false` | Log what would be written |

## Proactive

### `[brown_nose]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | The example ships `false`. Leave it off until you have read [proactive.md](proactive.md) |
| `intensity` | `5` | 1 to 10 |
| `dms_enabled_by_default` | `true` | New DMs are enrolled |
| `groups_enabled_by_default` | `false` | |
| `ghost_model` | `claude-opus-4-8` | The observer's model |
| `prescreen_enabled` | `true` | Cheap first pass |
| `prescreen_model` | `claude-haiku-4-5-20251001` | |
| `default_timezone` | `America/New_York` | For active hours |
| `max_ghost_ticks_per_day` | `20` | Counted from the spend ledger |
| `max_concurrent_fires` | `3` | Global semaphore |
| `schedule_jitter_min_minutes`, `schedule_jitter_max_minutes` | `0`, `35` | Randomised delay before a fire |
| `fire_defer_min_minutes`, `fire_defer_max_minutes` | `5`, `15` | Delay after a decision |
| `min_seconds_between_fires` | `90` | Spacing between proactive turns |

### `[triggers]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Evaluate model authored data triggers |
| `tick_seconds` | `60` | |

### `[announcements]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Offer capability news inside turns people are already having |
| `window_days` | `30` | Activity window |
| `min_active_days` | `12` | Distinct active days in the window to be eligible |
| `min_tenure_days` | `21` | Time since first message |
| `cooldown_days` | `14` | Between hearing about anything |
| `reoffer_cooldown_days` | `2` | Between chances at the same item |
| `max_offers` | `3` | Then the pairing is exhausted |

## Skills

### `[skill_curator]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Background curator |
| `model` | `claude-sonnet-5` | |
| `min_interval_hours` | `24` | |
| `lookback_days` | `14` | Messages sampled |
| `max_curated_skills` | `12` | Hard ceiling |
| `retire_unused_after_days` | `30` | Unread curated skills are retired |
| `review_after_reads` | `3` | Reads that trigger a review |
| `review_interval_days` | `14` | |

### `[public_skills]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Allow publishing self skills to other conversations |
| `consent_db` | `skill-consent.json` | Under `data_dir/state` |

### `[skill_suggest]`

A decision model reads each incoming message against the skills the
conversation has and names one in the turn's envelope when it is sure enough.
Off by default: it sends the text of every incoming message to the model's
provider (only an endpoint that keeps nothing may answer), and needs `[keys].openrouter`. See `docs/skills.md`.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Score incoming messages against the skills |
| `model` | `typesafe/jev-1.13` | The decision model, through OpenRouter |
| `threshold` | `0.9` | A skill is named at or over this probability |
| `max` | `2` | At most this many skills named in one turn |
| `wait_ms` | `400` | Once a turn is otherwise ready, how much longer it waits for an answer that has not come |

### `[skills_marketplace]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | |
| `allowed_sources` | `["anthropics/skills", "edmund-harness/edmund-skills"]` | GitHub repositories installs may come from. The example lists only the first |
| `installed_db` | `installed-skills.json` | |
| `require_approval_for_scripts` | `true` | Installed skills with scripts are inert until approved |
| `fetch_timeout_seconds` | `20` | |

## Recovery and alerts

### `[recovery]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | |
| `sweep_interval_seconds` | `60` | |
| `stale_threshold_seconds` | `90` | Inbound newer than outbound by this much is stuck |
| `cooldown_minutes` | `30` | Between recovery attempts per session |
| `max_heal_failures_before_alert` | `3` | |
| `max_age_hours` | `24` | Older stuck sessions are left alone |
| `fallback_notice_enabled` | `true` | Send a "still on it" note |
| `fallback_notice_after_minutes` | `10` | |
| `fallback_notice_text` | `hit a snag getting back to you — still on it` | |

### `[alerts]`

| Key | Default | Meaning |
|---|---|---|
| `operator_handle` | `""` | Where operator alerts are sent. Blank logs only. Also exempts this DM from per person credits |
| `min_interval_minutes` | `30` | Dedup window per alert signature |

## Money

### `[keys]`

All default to empty, and empty disables the feature that needs the key.

| Key | Used for |
|---|---|
| `openai` | Transcription fallback, some tools |
| `gemini` | Video understanding fallback |
| `elevenlabs` | Speech |
| `openrouter` | The house generation key |
| `brave` | Brave's engine in `web_search` (the only one for news, images, videos and page text), and the last resort of `web_fetch`. Page text needs LLM Context switched on for the key and some credit on the account |
| `openrouter_provisioning` | Minting per person keys for credits |
| `stripe_secret` | Checkout sessions |
| `stripe_publishable` | Unused today |
| `stripe_webhook_secret` | Without it every webhook is rejected |

### `[openrouter]`

| Key | Default | Meaning |
|---|---|---|
| `max_image_price_usd` | `0.2` | Refuse models above this. Example ships `0.5` |
| `max_video_price_per_second_usd` | `0.5` | |
| `max_audio_price_usd` | `0.1` | Example ships `0.5` |
| `default_image_model` | `google/gemini-3.1-flash-image-preview` | |
| `default_edit_model` | `black-forest-labs/flux.2-pro` | |
| `default_video_model` | `google/veo-3.1` | |
| `default_audio_model` | `openai/gpt-4o-audio-preview` | Example ships `openai/gpt-audio-mini` |
| `default_audio_voice` | `alloy` | |
| `video_poll_interval_s`, `video_max_wait_s` | `20`, `600` | |

### `[credits]`

Off by default. See [generation-credits.md](generation-credits.md).

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | |
| `starter_usd` | `0` | Free credit for a new wallet |
| `low_watermark_usd` | `1` | Below this the model mentions the top-up link |
| `credit_ratio` | `0.9` | Credit granted per dollar paid, after fees |
| `min_topup_usd`, `max_topup_usd` | `5`, `200` | |
| `presets_usd` | `[5, 10, 20]` | Buttons on the portal |
| `product_name` | `Edmund generation credit` | Stripe line item |
| `stripe_product_id` | `""` | |
| `stripe_tax_code` | `txcd_10105001` | Required on Stripe Managed Payments |

### `[tools]`

| Key | Default | Meaning |
|---|---|---|
| `stt_model` | `whisper-1` | |

### `[web_search]`

The engines `web_search` offers besides Brave. The two with a model run on that
CLI's own sign-in, and the model only starts the search, so a small one does. See
[tools.md](tools.md#web).

| Key | Default | Meaning |
|---|---|---|
| `openai_model` | `""` | A `gpt-*` model that runs OpenAI's search through Codex. Empty leaves the engine out |
| `claude_model` | `claude-haiku-5-5` | The model that runs Claude's web search through Claude Code. Empty leaves it out |
| `duckduckgo` | `false` | DuckDuckGo, opened in this Mac's own hidden browser. macOS only; no key and no plan |

## Channels and surfaces

### `[sms]`

Off by default. Twilio credentials come from the environment, not this file.
See [sms-channel.md](sms-channel.md).

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | |
| `from` | unset | Your Twilio number in E.164 |
| `messaging_service_sid` | unset | Preferred over bare number sends |
| `public_base_url` | unset | Must match the webhook URL configured in Twilio exactly |
| `webhook_port` | `4790` | Loopback listener |
| `allowlist` | `[]` | Who may text |
| `allow_unknown_senders` | `false` | |
| `max_segments_per_message`, `max_parts` | `3`, `3` | Up to 10 |
| `normalize_to_gsm7` | `true` | |
| `carrier_handles_keywords` | `true` | STOP, START, HELP handled upstream |
| `help_text` | a default line | Reply to HELP. Set your own; the built in default names the original operator |

### `[webchat]`

The website. Off by default; see [website.md](website.md).

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | |
| `origin` | `""` | Its address: `https`, and used by nothing else here |
| `port` | `4750` | Loopback listener for the tunnel |
| `tiers` | `["operator", "contact"]` | Who may open their conversation there. Never guests |
| `groups` | `false` | A read-only page of tasks for each group chat, opened by a link anyone in the group can use for a week |
| `link_minutes` | `1440` | How long an unused link or code works, in minutes. A day at most |
| `idle_days`, `max_days` | `14`, `90` | When a browser is signed out: unused, and in any case |
| `max_upload_mb` | `50` | One file |
| `max_message_chars` | `16000` | One message; longer than this is sent as a file |
| `announce_sign_in` | `true` | Text the person when a browser signs in |

### `[topics]`

What each direct conversation has been about, sorted by a small model. Off by
default: it sends the text of those conversations to OpenRouter, to hosts that
keep none of it. Needs `[keys].openrouter`.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | |
| `model` | `deepseek/deepseek-v4.1-flash-1214` | |

### `[dashboard]`

| Key | Default | Meaning |
|---|---|---|
| `port` | `4747` | Operator UI |
| `bind` | `127.0.0.1` | This Mac only. `0.0.0.0` puts a PIN gated http UI on your LAN |
| `pin_hash` | `""` | Empty refuses every login; set it with `edmund dashboard --pin` |
| `session_days` | `30` | Cookie lifetime |
| `external_url` | `""` | Public base for portal links; overrides the tunnel file and LAN address |
| `public_port` | `4749` | Loopback listener that serves only portal and payment routes |

### `[instant_share]`

| Key | Default | Meaning |
|---|---|---|
| `admin_password` | `""` | Passed to the share server |

### `[integrations]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | |
| `dir` | `./integrations` | |
| `config_file` | `./integrations/integrations-config.yaml` | Per machine enable and access overrides |

### `[evals]`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Weekly persona evals and probes on persona change |
| `judge_model` | `claude-haiku-4-5-20251001` | |
| `weekly_samples` | `8` | Up to 30 |
| `probe_on_persona_change` | `true` | |
| `probe_model` | `""` | |
| `regression_threshold` | `2` | |

## Integration sections (opaque to core)

| Section | Owner | Notes |
|---|---|---|
| `[cloudflare]` | cloudflare-browser | `account_id`, `api_token` |
| `[radaromega]` | radaromega | `enabled` (example `false`), `package_path`, `cdp_port` 9222, `refresh_hours` 6 |
| `[mirror]` | mirror | `enabled` false, host, port 8789, `token` required when enabled, speech settings, `session_key` |
| `[kitchen]` | kitchen | `enabled` true, `dir`, `price_max_age_days` 21. The shipped default `dir` is an absolute path from the author's machine; set your own |
| `[printer]` | printer | `enabled` false, `host`, `access_code` (LAN password, never in tracked files), `serial`, `approvers` (default: operator handles), `plate`, `timelapse`, `slicer_path`, `page_origin` (default `[shelf]` origin), `approval_ttl_hours` 12, `auto_progress` [25, 50, 75]. See integrations/printer/README.md |

## Environment variables

`.env` is sourced by the daemon's launchd wrapper and reaches the daemon and
every child process, but not the dashboard or the other services, and not
`bun run dev` unless your shell exports it. `.env.example` lists what is
commonly set. The variables the runtime itself sets for its subprocesses
(`EDMUND_SESSION_KEY`, `EDMUND_SANDBOX_PATH`, `EDMUND_DATA_DIR` and the rest)
are not for you to set.

| Variable | Purpose |
|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_AUTH_TOKEN` | SMS. The auth token is required for webhook signature validation |
| `OPENROUTER_API_KEY` | Fallback for some skill scripts |
| `EDMUND_LOG_LEVEL=debug`, `DEBUG=1` | Verbose logging |
| `EDMUND_REPO` | Repository root for the CLI |
| `EDMUND_CONFIG_PATH` | Config path for subprocesses and hooks |
| `SKYSTREAM_API_HOSTS`, `SKYCAM_CAMERA_HOST` | LAN hosts for two personal skills |
| `KITCHEN_*`, `INSTANT_SHARE_*`, `CONSTELLATION_REPO` | Integration and skill specific |

## Media, the shelf and the CLI

### `[tools]` speech to text

| Key | Default | Meaning |
|---|---|---|
| `local_stt_model` | `models/ggml-small.en.bin` | whisper.cpp model file, relative to the data dir. Tried before any hosted backend |
| `whisper_cli` | `whisper-cli` | The whisper.cpp binary (`brew install whisper-cpp`). Missing model or binary = hosted only |

Videos are watched locally: frames on contact sheets the model reads, plus the
transcript. A hosted video model is used only when `analyze_video` names one.

### `[shelf]`

| Key | Default | Meaning |
|---|---|---|
| `origin` | `""` | The public name for everything the assistant hands people that is not a kitchen page: shelf files at `<origin>/shelf/<token>/`, the pages it builds, and whatever is mounted on the public router. Empty = no shelf. It may be the kitchen's name (`[kitchen] site_origin`), or a second one; see below |

With two names, each serves only its own: the kitchen's name serves household recipe and inventory pages, and this one serves the rest. A person who opens an old link at the kitchen's name is redirected; a program (a webhook, a link preview) is answered where it asked. The second name can be the portal's (`[dashboard] external_url`): the portal's listener hands the public router any request for a shelf link, a built page or a mount, so no extra tunnel route is needed.

### The Claude CLI

Not pinned on purpose: `claude update` reaches Edmund underneath. On boot and
every 30 minutes the daemon reads `claude --version`; a version it has not
checked gets a canary through a one-shot and a stream-json worker turn, and a
failure alerts the operator. The last result is in `data/state/cli-version.json`.


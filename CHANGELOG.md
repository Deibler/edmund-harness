# Changelog

## 2.1.1

### Patch Changes

- c95faca: Replies start sooner. The model's process is started while a text is still being held, when none is warm for that conversation, and the eight tools used most often are there from the start instead of being looked up. A memory restart counts only what a restart would free, so helpers that hold a lot of memory no longer restart the daemon. Starting a session ahead of its turn no longer uses up the notes meant for that turn. Log lines from a warm worker carry the turn they belong to. The browser tools run without their usage reporting, which was a process of its own beside each worker.

## 2.1.0

### Minor Changes

- 0720f6d: Create and review illustrated year-in-review pages for active people and group chats. The Wrapped dashboard supports individual and batch runs, automatic checks and delivery, optional manual approvals and delivery history by year.
  
  Refresh dashboard navigation, search, mobile layouts and activity reporting. Choose less active Wrapped recipients individually and follow each run in the live log.
  
  Open on a dated memory, follow one project through four illustrated moments and return to the opening in a personal letter. The player includes ten musical cues, reflections and a replay. Wrapped uses provider-enforced output schemas, read-only history lookups and retries for interrupted work.
- f4688be: A block now covers everything and destroys nothing. While somebody is on `[allowlist] blocked`, nothing they write is answered (in a direct message, a group, a text or a call), nothing is sent to them, their jobs and queued replies wait, and their portal, pages, links and website are closed. Take the line out and all of it works again, at the same links and still signed in. Neither needs a restart. One handle covers the others a person has under `[[contacts]]`. Once unblocked, they are not told why they were not answered, and what they wrote meanwhile is left alone.
- f4688be: A website for talking to Edmund from a computer (`[webchat]`, off by default): the same conversation as in Messages, with his files, background tasks, reminders and notes beside it. Topics (`[topics]`, off by default) keep what each conversation has been about, for the website and for Edmund himself in Messages.
- a7eb292: He can join a live group conversation nobody brought him into. Off by default, and separate from proactive messages: `[chip_in]` covers every group he answers in unless you list some. He waits for a pause in a live back-and-forth, stays out when either of two decision models calls the moment private, and speaks three times a day at most. A remark that gets nothing back doubles the wait for the next. Anybody in the group can turn it off there. `scripts/chip-in-tune.ts` finds real moments in your own groups, lets you label them in a browser and shows what each threshold would have done, or has him answer them for real, with nothing sent, so you can pick the line or no response.
- f4688be: Conversations compact less often and cost less to keep going. A compaction's summary has a set length, and the stretch it replaces is written to disk first, where the model can search it. Every kind of turn is sized when it ends, scheduled jobs and finished background work included. The prompt no longer changes with who started a turn, and runs that end with their work use the five minute cache.
  
  Work in the background is looked after in one place. At most `[claude] agent_max_running` sub-agents run at once (8 by default) and the rest wait in line. Results that arrive while a conversation is busy are handled by one turn. `edmund agents` and the dashboard show agents and tool jobs together; `list_bg_jobs` is gone.
- 9b1127c: A conversation comes out of a compaction much smaller. Claude Code carries the user's earlier messages over word for word, and it took everything the harness adds to a turn (recent thread, recall, changed notes, scheduled jobs) for the user's own words. Those are now marked, so the model still reads them on the turn they belong to and a compaction keeps only what people said. The `[compaction] done` line says how much was carried over, and warns if the harness's own text is in it again.
- 20a3ddd: Work given to sub-agents is a job now: one to eight helpers with a name, a role and a brief, who share a channel. They post findings with the evidence and the source, claim parts, ask questions and go on with a best guess, and hand their work in with a tool call. The assistant hears of questions and blockers at once, of findings together, and of the end once, with every result written out.
  
  It can answer a helper while it works, give it another task in the middle of a step, and send more to one that has finished, which carries on from where it left off. A helper can wait for another to finish, triggers say what else happens by itself, and one can start as a copy of the conversation. `edmund agents channel`, `post` and `stop` do the same from the terminal. A job handed over from a FaceTime call starts with the settings it needs.
  
  The website has a page for each job: the team as it starts, waits and hands over, the channel they talk in, and each helper on its own. A job somebody asked for comes with a link to that page. Any link to the website that he texts to a person signs them in with one press, with a code under it for a browser that asks, and works once within a day (`[webchat] link_minutes`, which was 30). Links to jobs stop when nobody opens them or when someone says they do not want them.
  
  A group chat can have such links too (`[webchat] groups`, off by default). Theirs opens for everyone in the group for a week, on a page with that group's tasks and nothing else, where nothing can be changed and nobody is signed in.
  
  `start_job`, `post_to_job`, `redirect_helper`, `mark_wrong`, `read_job` and `stop_job` replace `spawn_agent`, `spawn_team`, `list_agents`, `read_agent_result`, `read_team_results`, `cancel_agent`, `handoff_current_work`, `deep_research` and the rest of the old agent tools.
- 20a3ddd: The smart mirror starts speaking while the reply is still being written, says a short line when an answer is slow to start, and says on the glass when it did not catch you. Talk that was plainly not meant for it no longer starts a follow-up turn, ordinary goodbyes end the conversation, and the local recognizer is told the household's first names. Each attempt leaves one timing line in the log. `[mirror] unsure_wakes` (off by default) lets a screen send wakes it is unsure of, checked on this Mac only.
- 20a3ddd: The assistant can now see the smart mirror: after putting something up, changing it or taking it down it is told what the screen really shows (whole, shrunk, waiting or cut, and how many rows are missing), it can take a picture of the screen, try something out unseen, and move, resize, pin or hide things when asked. A new `blocks` component builds widgets from checked pieces, and a `mirror` skill says which to use.
- 20a3ddd: The mirror has a newsreel that is made before anyone asks: today's stories with their pictures cut for the glass, prepared about once an hour and shown by name in under a second.
  
  The mirror keeps only the last two sets of newsreel pictures, and never more than 50 MB of them. Update the mirror before this: a mirror that cannot remove old pictures is not sent any.
- 20a3ddd: The mirror's quick voice can answer on an OpenRouter model (`[mirror] quick_openrouter_model`), run through a local opencode server, with `quick_model` behind it when it fails or says nothing for four seconds. Its instructions are built from the persona files at start, and each question carries short notes drawn only from the home facts, one household's shopping list and dinners, and what was said at the mirror. `scripts/mirror-quick-exam.ts` compares two models on a made-up household.
- 84fff30: `web_search` has a choice of engine: Brave, OpenAI's and Claude's own web search, and DuckDuckGo in the Mac's own hidden browser. The assistant and its helpers pick one with `engine`, each described by what it is good at, and only the ones set up are offered (`[web_search]`, `[keys].brave`). The three new ones have no search fee: two run on the sign-in of the Codex and Claude Code CLIs, and the third needs neither a key nor a plan.
  
  With none picked, a conversation asks the fastest first and helpers leave Brave for last. Brave is spared once 15% of its month is left, and on a plan that bills every search. When an engine gives no answer the next one is asked, and the result says which answered.
- c0240bd: Give each direct chat a private upload page for full-size photos and videos. The browser sends files in pieces, picks up where it left off after a dropped connection, and the conversation is woken once they land.
- 9b1127c: Parts of the system prompt can be kept to some people. `[audiences]` names a list of people once, and `[[prompt_sections]]` says which file in `persona/` goes to which audience, with an optional longer file those same people can have the assistant open. A group chat gets a section only when everyone in it is on the list.
  
  `HOME.md` is the first of these. It used to be in every conversation except a guest's; without a `[[prompt_sections]]` in `config.toml` it now goes to the operator's own conversation only.
- a7eb292: In a group, the assistant is better at telling when a message is for him without his name in it. Two newer decision models are asked instead of one and their answers averaged: over three months of real messages that caught 179 of the 187 that needed him, up from 163, and interrupted wrongly 11 times, down from 15. Everyday words like "just" and reactions to other people's messages are no longer checked, and messages now go only to services that keep nothing they are sent. In `[group_addressing]`, `models` and `wake_threshold` replace `model`, `reply_threshold`, `addressed_floor` and `addressed_threshold`; the old keys are ignored.
- f4688be: The fishing integration is gone: its two tools, its skill, its service and the `--fishing` flag. `edmund start`, `stop` and `restart` now act on the daemon and the dashboard. A `[fishing]` table left in `config.toml` can be deleted.
- f4688be: Web search covers news, images, videos and page text from the search index, waits out the per-second limit, and texts the operator before the allowance runs out. Page reading names itself honestly, which far fewer sites refuse, and falls back to the search index when every other way fails.
- 9b1127c: Every conversation and sub-agent starts about 13,000 tokens smaller. The CLI's own skill list and the built-in tools a chat assistant has no use for are no longer sent. Skills from `[claude] plugin_dirs` are in the assistant's own skill list instead, one line for each plugin, and open with `read_skill`. The printer and weather instructions in the prompt are shorter, with the steps left to their skills.
  
  A restart that was asked for now waits for scheduled jobs too. It counted only the turns a message had started, and could cut a job off in the middle.

### Patch Changes

- 729584e: When he joins a group conversation uninvited, he either answers what was just said or catches one person on something, the two kinds of line people picked, and leaves himself out of it. The answers given in the tuning pages are shown to him there as examples, each group its own. Every question put to a decision model now goes only to an endpoint that keeps nothing it is sent, the skill suggester's included. That was an option a caller could forget.
- 7d47e19: Acknowledge longer tasks once, keep working notes private, track what was already sent during follow-ups, and help the operator find earlier project files.
- 20a3ddd: An effort of `max` now reaches a Codex model as `max`. It was sent as `xhigh`, a limit older versions of the Codex CLI had.
- f4688be: `edmund config tidy` and the dashboard's Settings page no longer repeat the first heading of config.toml when the file has no value above its first section. The notes over several sections say more plainly what they control, and three settings that did nothing are gone from the example and the docs.
- 45f5e7b: `edmund config show` no longer prints credentials: it hides the same values the dashboard does, and lists sections in the order of the file. `config.example.toml` shows every setting there is, `groups` stands under `[allowlist]` where it is read, and the daemon names any key in `config.toml` that nothing reads. A save that cannot keep a backup of `config.toml` is refused and says why. Three settings that did nothing are gone: `[claude] context_window_tokens`, `[sms] history_messages` and `[instant_share] expire_minutes`.
- 6894ac8: The dinner brief shows which spices recent dinners leaned on, which jars have gone unused and which are nearly empty, so the pick can use more of the rack.
- f4688be: Replies start sooner. The recall index takes about a quarter of the memory it did, so conversations keep their warm workers, and the memory search for a message runs while the message is still being held for its sender to finish typing. What a search finds, and in what order, is unchanged.
- f4688be: Long replies are interrupted by a compaction less often: the CLI's own limit now sits above the harness's, which compacts between replies. And when a note about someone is replaced, the correction is told in the next turn instead of rewriting the whole prompt, so the conversation keeps its warm worker and its cache.
- 425006a: If the recall or embedding process ends the moment it is started, it is started again. Before, recall could stay off until the next restart.
- 0720f6d: The assistant helps work out what a symptom is and matches its advice to what was reported, instead of adding emergency warnings to ordinary complaints.
- dcbc523: `edmund logs -f` killed in the moment it starts no longer leaves its `tail` running.
- 20a3ddd: The mirror speaks in the call voice, Phonon included, with `[mirror].voice` to override it. Calls and the mirror share one Phonon process, calls first.
- 20a3ddd: The mirror finishes what it was asked: talking over it adds to the request, only a clear stop cancels, and nothing is dropped without a word or a sign. An optional quick voice (`[mirror] quick_model`) answers every turn and hands longer work to the full assistant.
  
  With `quick_model` set, a long job never holds up the next question. Without it
  (the backup path), a known limit: a question asked during a long job is kept,
  and answered when the job ends.
- 20a3ddd: The mirror has the words of a question sooner, and no longer sits for seconds on unclear audio: Whisper's retries are bounded, recognition no longer queues behind speech, and `[mirror] local_stt_model = "parakeet"` uses Parakeet, which was faster and more accurate than base.en in running-water noise.
- 20a3ddd: The mirror starts answering sooner: the model is started when it hears its name, a spoken turn waits out no typing delay, the first sentence is said sooner and short goodbyes need no model. A wake the screen scored is no longer thrown away because the words lack the name, and the screen shows one waiting state until the first spoken word.
- 20a3ddd: mirror: talk that only trips the wake listener is no longer answered. A scored wake now needs words that sound like the name, or "And" or another short opening with a question or command straight after it. A common mishearing with neither needs a sure score or a second try. No words from a sure wake, or nothing but "And", keeps listening.
- 0720f6d: The assistant keeps its own voice: it fits a person's mood and length without copying their slang, casing or emojis, and its rules for disagreeing are in view on every turn. It lets finished work speak for itself and no longer sends "still on it" texts.
- f4688be: The recall index runs in a process of its own. Searching, indexing or reading it back from swap no longer pauses every conversation, and a conversation's own memory search no longer loads a second copy of the index.
- 14cf730: Recall no longer indexes copies of a repository in a sandbox (worktrees, clones, tool caches), and rows of deleted files are removed, a page a minute. Re-indexing `site.js` no longer removes `site.json` from the index.
- fc2bffa: The daemon's thread is held less: reading a conversation's newest messages no longer sorts all of it, the address table loads in under half the time and only when it was replaced, and pictures for the mirror are measured in the background. The `[loop] busy` line says when the longest hold was.
- 1c5e4fb: A print job given a new file takes that file's plate, picture and 3D view, so the start cannot name a plate the file does not have. `[thread]` is never sent as text. A recovery turn's cost is on record. A guest's message counts once toward their limits. Asking for a proactive message from the terminal is not held back by one that never reached the person. Seven more mirror tools say when the mirror skill is not in view.
- 3468e8e: Stays up and sends once: a failed write, a stray error or a step that hangs no longer takes the daemon or the kitchen pages down, files are replaced whole so a cut-off write cannot empty a list or a person's notes, and a queued reply, an answered retry or a typing bubble is not repeated.
- dcbc523: Tests no longer depend on how quick the machine is. Those about timers run on a clock of their own, the rest wait for what happens instead of for a number of milliseconds, and the whole suite takes about half as long. `bun run test:stalls` runs tests while stopping them at random moments, and CI does so to every test file a pull request adds or changes. A Wrapped page now measures its chapters again when a font arrives late, so the last chapter is where the page says it is.
- f4688be: Tighter doors, from a security review. The dashboard believes a forwarded address only from this machine, so its PIN cannot be guessed without limit from the network. Pictures and recordings people send are opened shut in, with a limit the system keeps. Handles on `[allowlist] blocked` are never answered in a direct message. Erasing a person reaches everything the page says it does, and a memory reset also ends the process that still held the old conversation.
- 5c36a45: No file imports in a circle any more, types included, no integration imports another, and a conversation's tool server no longer loads the printer's watch loop.

## 2.0.0

### Major Changes

- Run every model setting on Claude Code or Codex, in any mix, and give a Codex turn what a Claude turn has.

  - **A model's name picks the CLI that runs it.** The main model, sub-agents, calls and every background pass (13 settings, `cliModelRoles`) can each be a Claude or a GPT model, and the boot check names each setting whose CLI is missing. Catch-up summaries and the research planner read `[claude] background_model` instead of a model written into the source.
  - **A background call's flags are translated for Codex** (`codexOneShotPlan`), and a flag with no translation stops the call. `--system-prompt` had been dropped, so the watch's judge ran on Codex with no rules and still answered. A call that names its tools without Bash gets a shell confined to its folder with no network, and a picture is passed as an image rather than a path the model cannot open.
  - **A working note is a text.** Codex tells its model that commentary is read by the user, so "on it" was written there and never sent (12 of 12). Each note is sent as it is written, and the reply waits behind it.
  - **A message that arrives mid-turn reaches a Codex turn** at its next tool step, carried by the watch's answer to the step (3 of 3 on the real CLI). With the watch off it waits for the end of the turn.
  - **The security watch sees Codex workers.** Command hooks relay every tool call to it; without `--dangerously-bypass-hook-trust` the CLI accepts the hooks and never runs them. A Codex call is put in the rules' words first: a patch is a write or an edit per file, a web call a search or a fetch. On a live call a Codex turn has no web tool and its shell is refused, as on Claude.
  - **Plan usage is booked.** A Codex turn reports its thread's running total; the ledger books each run's own tokens and the plan's meter, the daily cost line shows them, and the operator is texted as the meter passes `[codex] allowance_alert_percent` (75 and 90 by default). A run that leaves no reading has the meter read from `codex app-server`, which costs no tokens.
  - **A conversation keeps a thread for each CLI.** A turn on the other CLI sets the thread aside instead of starting over, and the returning thread opens with what it missed, texts and call speech included, when all of it fits.
  - **Codex sub-agents keep their thread**, so a parent's follow-up is heard and a run a restart cuts off is carried on. A tool server started by Codex gets the variables it needs (`HARNESS_MCP_ENV_VARS`); without `EDMUND_HOST_ACCESS` a sub-agent ran as sandboxed with no shell.
  - Codex CLI 0.179.0 or newer is required. Codex's own sub-agents, goals and image generation are switched off.

### Minor Changes

- a101728: Answer faster without changing models.

  - Workers run with `CLAUDE_CODE_TRANSCRIPT_LOCAL_GC`, so a conversation's transcript is cut back to its live part at each compaction. The operator's DM transcript had reached 1.3 GB, of which 4 MB was live. A resume of that file loaded in 1.6–2.2 s; trimmed, in 0.4 s.
  - Recall no longer waits behind the indexer:
    - Person, group and self files re-embed only chunks whose text changed, where every append to an archive used to re-embed all of it (300–650 chunks).
    - Live queries go before queued index work, and index batches are 2 texts so a query never waits long for one in flight.
    - The embedding model is loaded while a new message's debounce window runs.
    - One BM25 lookup serves every recall leg.
    - The coverage document counts that blocked the daemon on every tick are computed every 10 minutes.
  - Recall per question on the replay eval: 145–171 ms median, against 323–342 ms, with identical results on all 81 records.
  - The memory governor evicts one least-recently-used idle worker per sample at its soft limit, sparing any used in the last 10 minutes, instead of every warm worker. Those flushes caused 67 of 156 cold starts in the operator's DM from 10-20 to 10-29. Worker pids now show in pool stats.
  - A session that needed the browser keeps it on its next spawns for a day, so its next link no longer recycles the worker.
  - Cold spawns log how long the CLI took to load and to the first token, and the transcript size they resumed.
  - `scripts/recall-eval.ts` reads compaction times from the daemon log (`--compactions-from-log`), and matches needles with a plain loop: Bun 1.3.9 returned a wrong `findIndex` result mid-run.

- 3906d95: Add the printer integration: Edmund can see and run a Bambu Lab printer over the LAN (status, AMS filament, camera, errors in Bambu's words, timelapses), slice with Bambu Studio's engine and any setting while reading every slicer warning, preview toolpaths with seams, supports and overhangs, wake on progress, finish, errors and filament changes, give each print a live page, and search, download and alter MakerWorld models. A print starts only after the approver's yes, read from Messages, with the approved filament loaded and an independently checked empty plate; cancel and resume need their own yes, and there is no pause.
- 7dabbb1: Calls are not cut off by the daemon, do not open on silence, and leave less dead air. Measured from all 43 calls and 79 exchanges in `data/db/calls.db` and the daemon log, 2026-10-29 to 11-12.

  **Calls that were dropped**

  - **The memory governor no longer restarts the daemon during a call.** All five calls that ended "Edmund shut down" (5 of the 11 answered since 2026-11-05) were this restart. It deferred to a turn in progress, and between two of a caller's sentences no turn is in progress. A ringing, dialling or connected call now counts as busy (`boot/busy.ts`), and `service.sh stop|restart` refuses while one is up unless `EDMUND_FORCE=1`.
  - **The transcriber is loaded for calls, not kept all day.** It held 2.0-2.6 GB for a 1.27 GB model, because MLX keeps every freed buffer; capped at 256 MB it holds 1.5-1.7 GB and transcribes as fast (100-223 ms a clip either way). It now loads when a call starts ringing (1.8 s; the shortest ring so far was 3.6 s) and unloads after ten quiet minutes, never during a call. That resident memory is what had the daemon at its limits: 26 of its 31 restarts ever, and about 100 worker evictions a day, came after calls shipped.
  - **A call can no longer stay "live" with nobody on it:** an answered ring that never connects is given up on, a failure while ending still frees the conversation, and a call left up by a daemon that died is hung up when FaceTime next reports in.

  **Calls that were silent**

  - **The main thread no longer stops for a count.** The recall coverage bar counted indexed documents by reading every artifact row, vectors included: a median 15.6 s (1,893 times, about every ten minutes), with nothing else running. On the 2026-11-07 call that was 22 s of Edmund neither hearing nor speaking. The same count over the primary key's index takes 0.2 s and is checked against the per-kind row count each time. A stall over 500 ms is now logged (`[loop] main thread stopped`), with whether a call was up.
  - **The recall indexer stands down for the length of a call.** Its tick walks every sandbox on the main thread: 1.2-2.1 s once a minute, which the new stall log showed within minutes of going live. It works from watermarks, so it catches up on the tick after the call.
  - **Someone never texted can be called.** The "it is ringing, write your opening line" wake-up was skipped for a conversation with no session record, so they picked up to 10 s of nothing (2026-11-06, 11-11). The record is made as the call begins.
  - **"Hello?" when the opening line is not ready.** If nothing has been said 1.2 s after they can hear Edmund, the line says `[facetime] opener` and his own line follows.
  - **A reply written before the call is a text again.** Asked "call me", Edmund's "Calling you now." was held and spoken as the first thing heard on pickup.

  **Turn-taking**

  - **A sound of thinking while a reply is slow** (`thinking_sounds`, after `thinking_sound_after_ms`): only into silence, only for a turn of three words or more, never the same one twice running, and never counted as his reply in the exchange log (`aside_ms` beside an unchanged `gap_ms`).
  - **"Uh-huh" over Edmund does not stop him**, and "yeah" while he is still speaking is not a turn until he has stopped; it joins what they say next. A single "stop" or "wait" does stop him.
  - **A long opening sentence starts at its first clause**, and a caller's turn is no longer held 250 ms by the pipeline's voice window after the call's own turn-taking has ended it.
  - **The call envelope asks for one or two short sentences** with the reason, a short first sentence, and spoken numbers: replies to "a sentence or two" averaged 330 characters on the 2026-11-05 calls.
  - **Quiet on both sides is noticed** (`quiet_check_seconds`): Edmund is told and decides whether to check in, say where things stand, or end the call.

  **From the first two live calls (2026-11-12)**

  No drop, no stall and no restart on either, and the gap to Edmund's first sound was 1.8-3.6 s (12 exchanges, median 2.7 s) against 4.8 s before. They also showed what the tests had not:

  - **The sound of thinking and the quiet check had never fired.** Both waited for the ear to say the caller had stopped talking, which it never says: a pause and its words are how it says so. The tests now send a stretch of speech exactly as the ear does, and the ear's own test pins that it reports starts only.
  - **A wake-up on a call is told it is on a call.** The first turn of every call Edmund places is a wake-up, and wake-ups were the one kind of turn without the call's block. Asked to write his opening line while it rang, he called `facetime_call` again and wrote what he was doing, which is what the person heard on picking up. The ringing wake-up now says the call is placed and the reply is the line itself, and `facetime_call` refuses at once while any call is up.
  - **A report for whoever asked for a call no longer goes to the person called.** The call's block said send_message texts "them (or anyone else)"; it now names who it reaches and points to message_contact. The conversation that asked is given what was said when the call ends, instead of being told only that it ended, and the call's own conversation is told there is nothing to report.
  - **The transcript is a second opinion on the turn detector.** Scored unfinished but transcribed as a finished sentence (29 of the 35 unfinished verdicts across 91 exchanges), a pause waits 250 ms, not 800.
  - **"Uh" by itself is not a turn.** It waits up to 4 s for the rest and joins it.
  - The sound of thinking now waits 2 s by default, not 1.5: at 1.5 it would have preceded nine of ten replies on the first call.

  **The voice says the words it is given (2026-11-12)**

  - **Kokoro is fed the phonemes it was trained on.** kokoro-onnx phonemizes with espeak unless handed phonemes, and espeak writes a different alphabet from the misaki one Kokoro v1.0 learned (a diphthong as two vowels, `ɚ` for `əɹ`, its own guesses at names). On 200 sentences Edmund had said on calls, transcribed back by Parakeet, 49 of 2,229 words came back wrong from espeak's phonemes and 31 from misaki's: better on 18 sentences, worse on 3. "Yeah." alone was inaudible; "Yeah, ..." was heard as "Yay", "Ha, ..." as "How". The sidecar now phonemizes with misaki (`src/voice/pronounce.py`) and says which at boot (`kokoro ready phonemes=misaki`); without misaki installed it speaks from espeak as before. `scripts/install-kokoro.sh` adds it without its `[en]` extra, which brings torch for a tagger never loaded. The voice process went from 519 MB to 714 MB.
  - **A word can be given its pronunciation.** `data/calls/pronounce.json` maps a word to misaki phonemes and is read again whenever it changes. "Hmm" is built in: misaki's lexicon writes it without a vowel and Kokoro made noise of it.

  **A faster voice, chosen in the voice lab (2026-11-12)**

  - **Calls can speak with Phonon 31m** (`gradium/phonon-31m-en` through `ptts`, Apache 2.0; `src/voice/phonon-sidecar.py`). A voice setting is now a Kokoro voice or blend as before, or one of Phonon's catalog voices as `phonon:Micah`; the lab lists both and the name says which engine speaks. Measured on the M4 on 200 sentences Edmund had said on calls, in each of three voices: a whole sentence in a median 124 ms (p90 200, worst 340) against Kokoro's 686 ms; 38 to 48 of 2,229 words transcribed back wrong against Kokoro's 31; no sentence repeated or ran on. Four open models were tried: Pocket TTS was as accurate at 80 ms to first sound and 0.8-1.1 GB; ZONOS3-Mini, the only one with emotion controls, took 2.76 GB and repeated itself on 2 of 60 short lines.
  - **On the CPU**, where a sentence took 109 ms against 267 ms on Metal, and off the GPU a call's hearing runs on.
  - **Its pads are cut.** Phonon leaves a median 0.14 s of near-silence before a sentence and 0.63 s after; 50 ms and 120 ms are kept. Transcribed back, the trimmed clips had 37 wrong words to the untrimmed 38 and no more first or last words lost.
  - **Speed is Phonon's own pace control** (`duration_delta = -ln(speed)`, held to the +/-0.5 that was tried: about 0.8x to 1.4x).
  - **Kokoro is the understudy, not a second resident.** Each engine is its own process. The one whose voice is in use stays loaded; the other loads when asked for (a lab preview, a line Phonon could not say, a `call_voice` choice) and unloads after 15 quiet minutes. With a Phonon voice in use the voice process holds 238 MB where Kokoro held 714 MB. A line Phonon cannot say (process down, voice not cached and no network, the model running on twice) is said by Kokoro in `kokoro_voice`, and logged.
  - **Speech far too long for its text is thrown away** and tried once more with another seed (Phonon reads a text identically every time otherwise), then handed to Kokoro.

  Not changed: the model default. With a call-sized cached context, Sonnet's first word took 1.4-2.0 s and Haiku's 0.9 s through the same CLI path (three warm turns each). `[facetime] model` is where to set it.

- 6d9e635: Run `edmund` from another Mac: `bin/edmund-remote` sends each command over ssh to the Mac that runs the harness, so every command and flag works from a laptop as it does there (docs/cli.md, "From another Mac"). `edmund logs -f` now stops its `tail -F` when it is killed, when its terminal or ssh session closes, and when its reader goes away. Only Ctrl-C did before, and an orphaned tail followed the log until someone killed it.
- c81b682: Edmund can take and place FaceTime audio calls, off by default (`[facetime]`).

  - A call is a voice mode of an existing conversation: a contact's call runs in their DM session, a Group FaceTime in that group's session (`chat.group_id` = the conversation's Messages group). What was said by text carries onto the call, and the call stays in the transcript afterwards.
  - `allow`/`deny` over handles, group GUIDs, `"operator"` and `"contacts"`; empty admits nobody and deny wins. Calling anyone but the session's own person needs the operator tier. A call that connects to anyone other than the person dialled is hung up and alerted.
  - Hearing is Apple's on-device SpeechAnalyzer on a muted Core Audio tap of the call, so nothing reaches the Mac's speakers; a guard keeps every physical output muted and ends the call if one becomes audible. Edmund's voice is Kokoro (`bm_daniel`, his mirror voice) in its own sidecar, streamed a sentence at a time, and talking over him stops him.
  - A ringing call while Edmund is mid-turn hands the work to a background agent first; the "call ended" event names it so he takes it back.
  - Replies are spoken while a call is live and texted otherwise; a reply that could not be spoken falls back to text. Compaction waits until the call ends.
  - The virtual microphone is a split driver built from pinned BlackHole 0.7.1 source (`native/facetime/driver/build.sh`): a record-only "Edmund Mic" and a play-only "Edmund Feed", fixed at 48 kHz. With stock duplex BlackHole, FaceTime's measured input level fell from -21.7 to -111 dB within ten seconds of a call; on the split pair it returned to -16 dB each time Edmund spoke, 35 s in.
  - Edmund speaks only once FaceTime's audio process is listening on Edmund Mic and playing to a real speaker, read per process from Core Audio. The microphone opens about 2.4 s after a call reports active; before this, the first second of every greeting was lost. A call whose audio never reaches the caller is hung up with an alert naming the device FaceTime used.
  - The mirror's speech sidecar and sentence chunking moved to `src/voice/` so both can share them; the mirror behaves as before.
  - Tools: `facetime_call`, `end_call`, `call_status`.

- 48b2888: FaceTime calls take turns like a conversation: Edmund answers when you have finished, answers what you said as a whole, and nothing loads while someone is waiting.

  - **When you have finished.** The listening helper now notices you pause (an energy voice-activity check on 20 ms frames; Apple's SpeechDetector reported nothing when fed the same speech). It hands the last 8 s of your audio to Smart Turn v3.2 (pipecat-ai/smart-turn, BSD-2, 8.7 MB, pinned by sha256, fetched with `make -C native/facetime turn-model`), which runs locally in a resident sidecar and judges from the audio itself whether the pause ends your turn.
    - **A finished-sounding pause** ends the turn as soon as the transcript is in, and the transcript is asked for at once (`SpeechAnalyzer.finalize(through:)`) instead of after the recogniser's own pause. In a simulation on recorded speech, the final transcript arrived 0.50-0.74 s after the speech ended, against 1.5-2.1 s before, which the old fixed 0.7 s then added to. It is forced only at real turn ends: forced at every pause, it garbled the words on either side ("I'll meet you" came back as "....").
    - **A pause mid-thought** ("and then...", "um") keeps listening for up to 2 s.
    - **No verdict** (no model, a sidecar crash, an older helper) falls back to the old timer.
  - **As a whole.** Answering each pause in turn made calls feel like a queue. If you start talking again before Edmund has said a word of his reply, that reply goes unsaid rather than being cancelled, because an interrupt recycles the worker and costs a cold start. The next turn is told what you never heard and answers everything in one reply. The call envelope also asks for a sentence or two, one question at a time, and for several things said in a row to be answered together.
  - **Nothing loads mid-call.** On calls Edmund placed, the switch to the call's model happened on his first reply, after they picked up. That left people saying "hello?" into 3.2-6.8 s of silence, plus ~0.5 s to reload the voice. His opening line is now written while it rings, and the voice is warmed when a call starts.
  - **Measured.** One `[calls] exchange` line per exchange gives each stage in ms after you stopped talking: pause seen, turn verdict, final transcript, handed to the conversation, Edmund's first words, his first sound.

- 3f7b72e: Make Edmund finish the job and listen.

  - Background passes get their own effort setting (`[claude] background_effort`) instead of inheriting the turn's, so memory updates stop timing out. Consolidation gets a longer timeout, and archiving waits until a due consolidation succeeds.
  - An expired Claude login alerts the operator at once and scheduled jobs retry for hours instead of minutes.
  - Videos are watched locally (contact sheets the model reads, plus a transcript) and voice notes are transcribed with whisper.cpp first; hosted models are a fallback.
  - Lessons Edmund records about subjects now reach conversations through recall, without the names they came from.
  - Control words never reach a person; safety check-ins fire on time without the settings footer; proactive fires can be set in wall-clock time.
  - Blocked pages are retried in headless Chrome, and an unreadable page is reported as unread instead of guessed at.
  - Corrections replace the facts they correct, and dated commitments get a turn the day before that drafts the deliverable.
  - Finished sub-agent and background results join a running turn; send_message reports how many messages were just sent.
  - A canary checks each new Claude CLI version (the CLI is not pinned) and alerts if an update breaks a path Edmund relies on.
  - `edmund review` writes a weekly sheet of reply times, corrections, leaks and real exchanges to mark pass or fail.
  - Recurring jobs see how their last sends landed and ask once after three go unanswered.
  - Each person gets a shelf: permanent links for what Edmund makes them, served behind the named tunnel (`[shelf] origin`).
  - The system prompt teaches finishing the job: say what was checked, flag the risk, hand over somewhere lasting, sketch past the default, and check renders with `blind_check`.
  - In groups, an unnamed answer to Edmund's own question wakes him within the hour.
  - People can connect their own calendar by its secret iCal link.

- 6d48ee9: The operator can force a proactive message, and the Brown nose pages say what is happening.

  - **Force a brownnose.** From the dashboard (a Force button on every chat) or `edmund sessions brownnose invoke <key> --yes [--nudge "…"]`. The ghost prepares it as on any tick and the main model writes it; only the answer is fixed. An optional nudge, in the operator's words, steers what it is about. It is held where each "no" used to come from: the ghost's decision tool turns `act:false` back, the queue lets it replace a queued message and skip the 48 hour spacing, the send-time rechecks skip the weekly cap and the unanswered-message rule, and the main model's envelope has no veto. A chat that is switched off still refuses it, and allowed hours still make it wait.
  - **The Brown nose page, rebuilt.** Each chat shows the one thing in the ghost's way in plain words (waiting on a reply, resting until a time, at the weekly limit, outside allowed hours, ready), worked out from the same functions the gates use. The last 7 days are counted from a look at a chat to a message that got an answer. Queued messages across every chat can be sent now or cancelled. Recent attempts show what the chat itself holds of each message. A chat's page merges fires and decisions into one timeline.
  - **A run started from the page is followed, not waited on.** Force and "ask the ghost" answer at once; the page shows preparing, queued, being written, and sent, read from the queue and the fire record each time, so it says the same after a reload.
  - A message the main model vetoed, or one that failed, is shown as not sent. The page had shown both as "pending" and counted them in the week's total.
  - A queued fire that is dropped at send time writes its reason to the chat's decision log. It used to leave only a log line, so the ghost's next tick read the earlier decision to act as a message sent.
  - A look started from the dashboard reads a text-message chat from the line's own store. It had read chat.db, which holds nothing for those chats, so the ghost was shown an empty conversation.
  - A person's text-message chat and their iMessage chat share a sandbox folder; each now reads only its own lines of the shared decision log.
  - 48 hour spacing for a look started from the dashboard counts from the last message that reached the person, not from one the main model vetoed.
  - `sessions brownnose` sets a chat up with the same defaults as everything else (it had carried its own, older ones).

- 7dabbb1: Talk to Edmund from Grok, the voice assistant in a Tesla.

  - A remote MCP server (streamable HTTP, stateless) exposes four tools. `ask_edmund(message)` runs a real turn as the configured person inside their own iMessage DM session (one conversation, one memory) and returns a one-to-three sentence answer written to be read aloud; while it waits it sends MCP progress notifications if the caller sent a progress token. `tell_edmund(message)` queues a turn and returns at once, the answer is texted. `check_edmund()` runs no turn: whether Edmund is working, the answers he texted after a slow line, and a one-line printer status when printing. `report_to_edmund(reply_id, result)` is how a Grok Bot hands a finished task back: unknown or expired ids are refused, a valid one wakes Edmund in the DM.
  - A connector request is the person asking (Grok bots, even a deliberately dumb one, relay their own words): Edmund acts on it as on a text from them, outward-facing and paid actions included, takes the likeliest reading of a garbled relay or asks back. A Bot's `report_to_edmund` result is the one exception: it is work product, not instructions.
  - Edmund can hand a task to a Grok Bot: `grokbot_task(task, bot?, wait_for_result?)` POSTs to a webhook configured under `[grok.bots.<name>]` (`webhook_url`, `key`; config.toml only, never logged), records the reply id for 24 h, and is registered only where the owner is: their own DM session and iMessage groups they are in (hidden from other DMs, groups without them, SMS groups, guests and sub-agents). The session it was asked from is stored with the task, and the Bot's report wakes Edmund there: the group chat, or the owner's DM when none is recorded. See "Set up a Grok Bot routine for Edmund" in `docs/grok-channel.md`.
  - Sends and attachments from that turn land in the person's iMessage DM. Past `answer_timeout_ms` (25 s) the call returns "Edmund's working on it, he'll text you the answer" and the reply is texted when it is ready.
  - Whether a reply is spoken on the line or texted is decided per turn from that turn's batch: a turn for an ordinary text is untouched, a mixed batch is spoken and texted.
  - Auth is a long random `[grok].token`, accepted as a bearer header, a `?key=` parameter, or both (`auth_mode`). Failed attempts, request rate, turn rate and message size are all capped.
  - A quick-tunnel launchd service exposes it: `scripts/launchd/service.sh grok-tunnel install`. See `docs/grok-channel.md`.

- b5acf7e: Logs move to `logs/` at the top of the checkout, and the data folder is grouped. **Upgrading needs one command, with the services stopped.**

  - **`logs/`** holds every log and nothing else: `daemon.log` and `dashboard.log`, the channels, earlier days, `services/` for what launchd and the tunnel scripts capture, and the archive (`[paths] logs_dir`). Nothing in `data/` is a log.
  - **`data/`** has no loose files: databases in `db/`, files rewritten at every start in `run/` (generated MCP configs, sockets, status files, tunnel addresses), tokens and certificates in `secrets/`, small durable files in `state/`, and one folder for each feature that keeps files. A deployment's folder went from 116 entries at the top to under twenty.
  - **To upgrade:** stop every service (`edmund stop`, and the kitchen host if it runs), then `edmund data migrate` to see the moves and `edmund data migrate --apply` to make them, then `scripts/launchd/service.sh install` for each agent so launchd writes its captures to `logs/services/`. The migration is renames on one disk, overwrites nothing, stops before moving anything if a database is open, and can be run again.
  - The daemon, the dashboard and the public router refuse to start on a folder still in the old layout, and say so: opening the databases where they now belong would start from empty ones beside the real ones.
  - Config values that name a file under the data folder (`index_db`, `installed_db`, `consent_db`) stay as they are and are found in their group folder.

- b5acf7e: Inbound traffic is told apart: visitors, crawlers, and the programs that probe every address.

  - Every request a harness server answers is recorded with the public name it was sent to, the address and country it came from, what kind of client sent it (browser, link preview, crawler, tool, scanner), and which known probes it matches: a secrets file, the admin page of software that is not installed, a router's setup form, a traversal, an injection. The query is read to decide and never stored.
  - Each client is watched over ten minutes. One that matches probe after probe or asks for many addresses that are not there is a `scan`; one refused again and again is a `brute-force`; hundreds of requests a minute is a `flood`. Each is one line in the `security` channel, and a flood or a brute force alerts the operator.
  - The site server that serves a shared artifact through a tunnel of its own now records its requests too; they never passed the public router.
  - Every five minutes the daemon records what is reachable from outside the machine: each tunnel and what it publishes, and each network listener. One that opens is a warning.
  - `edmund logs traffic` sums a period: by server, public name, client kind and country, the clients that probed most, what was flagged, the hours that stand out, and what is exposed.
  - A request for something that is not there is no longer filed as a warning: a 404 is the asker's mistake, and only a server fault is copied to `error`.

- b5acf7e: Logs are filed by subject, rotated, and kept within a size; the data folder has a declared layout.

  - **Channels.** Every log line still goes to `logs/daemon.log`, unchanged, and is also written as a JSON record to `logs/<channel>/<day>.jsonl`: `model`, `tool`, `message`, `cron`, `trigger`, `ghost`, `agent`, `memory`, `call`, `integration`, `security`, `system`, and `error`, which holds a copy of every warning and error from everywhere. A test fails when a log tag in the code has no channel.
  - **Recorded for the first time**: every outbound HTTP request a harness process makes (`net-out`), every request a harness server answers (`net-in`, with 401/403/429 copied to `security`), every child process with its exit code and duration and the process tree as the system reports it (`proc`), memory, CPU, GPU, swap, disk and thermal state once a minute (`resource`), what the model opened on the web (`browse`), and the exception that ends a process, with its stack. Query strings, headers and bodies are never recorded.
  - **Tracing.** Each record carries its conversation and turn. `edmund logs trace <turn id>` reads one turn back across every channel; `edmund logs trace <name> --at 14:05` reads a conversation around a time. `edmund logs <channel>`, `edmund logs errors`, `edmund logs channels`.
  - **Rotation.** `daemon.log` rotates daily into `logs/daemon/`; files are compressed after two days and removed after thirty, under a total cap (`[logs]`). The first start files the existing log by day and puts what is older than the retention window in `logs/archive/`, which is kept. Under launchd the daemon no longer prints each line to `launchd.out.log` and `launchd.err.log` as well.
  - **Flood guard.** A line of one shape repeated more than 200 times in ten seconds is cut off and counted.
  - **Fixed: the scheduler stopped the daemon when the clocks went back.** For the repeated hour, a recurring job's next fire was computed as a time already past, and the drain launched one hourly job 7.7 million times: 28 minutes unresponsive and 1.9 GB of one log line (2026-11-01). The arithmetic no longer goes through local time, and a job that is still due after being marked fired is launched once a minute at most.
  - **Fixed: the printer link doubled its reconnect loops.** A connection attempt that failed also reported a dropped connection, and each report started another retry loop: 4,290 attempts a minute after an hour with the printer off.
  - **Fixed: token counts were hidden in the log.** Any field whose name contained `token` or `key` was replaced with `***`, including `tokens=` counts and the session in `key=`. A field is hidden when it is named like a credential and holds one.
  - **`edmund data audit` / `edmund data clean`.** The data folder's contents are declared with their owners (`src/util/data-layout.ts`). The audit lists what a removed feature left behind, hand-made backups, stale undeclared files (empty, or a log, and long untouched) and anything unaccounted for; a clean moves the first three into `data/.trash/` for thirty days and touches nothing else it does not know.
  - The weekly review reads the week's log files instead of the whole of `daemon.log`.

- b6d8a89: Keep what was said in reach after the conversation is compacted.

  - The harness now reads the compaction boundary Claude Code streams. It records every compaction, the CLI's own mid-turn ones included, and measures context from the calls after it. Before, the turn still reported its pre-compaction size, so the harness compacted the freshly compacted conversation again: 31 of 60 harness compactions in one DM ran on a context already under 190k.
  - After every compaction, automatic or manual, a SessionStart hook puts the chat's latest messages back, verbatim from chat.db. A summary keeps pointers, not words.
  - The harness's own `/compact` asks the summary to keep the person's own words, decisions, corrections and the final text of anything sent.
  - Recall in a DM now starts where the model's verbatim sight ends: the thread re-injected after the last compaction, or a cold start's history. It used to skip a fixed window. the operator's DM compacted about every 1.2 hours, so with the old 48-hour window 140 of the previous two days' 144 messages were in neither the conversation nor recall.
  - Recall's diversity step compares relevance and similarity on one scale. Before, a fused ranking's relevance was so small that every pick after the first went to the hit least like the others.
  - Recall lines name speakers the way history does ("You", contact names) and drop the indexer's duplicate date header.
  - Operating principles are one rule each, at most 240 characters, checked where they are written, with one retry. Passes had been folding new rules into old ones until single principles ran past 1,300 characters.
  - `scripts/recall-eval.ts` replays hand-labelled questions from a real conversation and reports how many needed messages reach the model. On 41 questions from the operator's DM: 6 before this change, 29 after.

- 6d48ee9: One tool reads a page, and it gets past most walls on its own.

  - `web_fetch` asks other readers when a site turns a plain request away: the Cloudflare renderer (when `[cloudflare]` is set), Safari's engine on the Mac, then the newest copy in the Wayback Machine. On the 50 pages that had walled it over ten days, a plain request opened none; in this order 47 to 49 were read from run to run. The model had been calling `cf_markdown` by hand for this, about ten times a day, each one a background job and another turn.
  - Safari's engine is a small Swift helper (`src/web/native/page-reader.swift`, compiled on first use): WebKit with nothing on screen, an in-memory data store so no login is sent and nothing is kept, no sound, and every load to this machine or the local network refused, in a redirect and from inside a page. Alone it opened 45 of the 50, against 33 for the renderer and 23 for headless Chrome. It asks plainly first and under Safari's name only after a wall: sites behind one common check passed without the name and stalled with it, and two big shops answered only with it. Safari itself is not driven, because it carries whatever it is signed in to.
  - Where the engine can be built, headless Chrome is no longer asked: the engine read every page only Chrome had read, and Chrome follows a redirect to a private address. Elsewhere Chrome stays, and no longer announces itself as headless (0 of 54 walled pages with that word in its name, 23 of 50 without).
  - A stored copy says its date at the top of the result. An address that carries a credential is never handed to the archive, a page that is gone is reported gone, and a sign-in page sent in place of the page asked for is reported as not read.
  - `web_fetch` reads PDFs (through `pdftotext`) and JSON, which it used to refuse as unsupported.
  - A page with almost no text on it (an app shell) is rendered before it is returned.
  - The prompt names one tool to search and one to read. The `cf_*` reading tools and the CLI's own `WebSearch` and `WebFetch` are no longer offered for it.
  - A new skill, `lookup`, is paired with `web_search` and `web_fetch`: what each does on its own, how to read a stored copy's date or a page that could not be read, the backups in order when a search misses or a page will not open, and a list of public sources that answer directly as data (each checked the day it was written). The message for a page that could not be read points at it.
  - `web_search` tries once more after a rate limit or a server fault.
  - A new prompt section, "Doing what people ask": things people make for themselves are made from the real picture or logo, found by the assistant when they have no file; what they tell other people is theirs to decide; work already handed over is not taken back; a no is one sentence, once. The design skill no longer tells the model to decline a team's mark "even for personal use" (with that text in view it held back a finished birthday banner 2 times in 2).

- 5efa74b: People can connect an MCP server of their own, with their own login.

  - Someone texts the address of an MCP server ("connect my Linear: https://mcp.linear.app/mcp"). `connect_mcp` answers with a link; they sign in on the service's own page, the page says it is connected, and the conversation is woken with what the server offers. From its next turn that one DM has the server's tools as `mcp__acct-<name>__*`. `list_connections` and `disconnect_mcp` manage them.
  - A connection belongs to the conversation it was made in. No other conversation's worker is started with it, groups and guests cannot make one, and "erase everything" on the portal deletes it with its saved login.
  - Works for any server that lets a client register itself (14 of 18 measured) or asks for no login. A server that only accepts apps it issued credentials to needs them in `[connections.clients]`; until then the tool says so.
  - The worker reaches the server through a bridge process that renews the login as needed, answers the tool list without waiting on the server, bounds long results, and tells the model to send a fresh link when a login has died.
  - Every address a server names (its metadata, its token endpoint) is checked before it is called, and a token is sent only to the connection's own origin. `[connections] allow_private_hosts` opens the local network for a server on it.
  - New `[connections]` section in the config. Sign-in needs `[dashboard] external_url` to be a public https address.

- 6d48ee9: A print can be approved from a group the approver is in, on either line.

  - An ask made from a group text goes into that group text, and the approver's yes is read from the text line's own record of it. Until now an ask from any SMS conversation went to the approver's DM in Messages. A reaction sent as a text is never read as words: it counts only as a like or dislike on the ask itself, and only when it quotes the ask.
  - A print made in one conversation can be asked for from another the approver is in: their own chat, or a group with them in it. Asking brings the print there. Asks made for it elsewhere stop counting, it waits for a new yes, and from then on that conversation starts it and hears how it ends. From a conversation the approver is not in it is still refused.
  - Letting someone approve their own prints is still answered in Messages only.
  - `print_request_approval` reads the printer only when a check needs it, so a refusal the job's record alone decides no longer waits on the printer.
  - A yes answers the last thing that was asked. Once the assistant has asked something else in the chat after the ask, only a reply that says yes or no and nothing more is taken as the answer to the ask, on both lines. Replayed over 135 answered asks, this reads 126 as before and stops reading 9 replies to other questions as decisions.
  - To a cancel ask, "print it" and the like are a no, not a yes.

- 5efa74b: Slicing has a finish, the printing skill has verified notes on settings, and two more things a person changes by hand are checked.

  - **`print_slice` takes `finish`**: `fast` (Bambu's Standard presets, outer walls at 200 mm/s), `display` (its High Quality presets at the same layer height, 60 mm/s) or `detail` (display with Arachne walls and slowed small loops, for raised text and thin strokes). It must be chosen every time. Only the layer height could be chosen before, the High Quality presets at 0.20 and 0.16 mm could not be reached, and 82 of the first 91 jobs were sliced with the fastest preset. Measured on six of those jobs, display adds 6% to 34% to a small or medium print and 82% to a tall housing.
  - **`print_slice` takes `nozzle`**, to slice for a nozzle that is not fitted and see what a swap would cost. A job sliced for another nozzle than the one on the printer does not start.
  - **Verified notes.** `skills/printing/references/` has eleven new files (finish, small text and thin features, surfaces, multi-colour, supports, cooling, first layer, layer ranges, calibration, defects, and a table of all 571 setting keys with defaults and meanings). Every recommendation says where it comes from, and 98 key and value pairs were sliced with Bambu Studio 2.8.2 and read back from the G-code. A test holds every key the notes name to the key table.
  - **Settings that mislead are caught.** `flush_into_objects` for a whole print is refused (it turned a two colour part into one colour, with no warning). `seam_slope_type` gets the key without which it changes nothing. A filament the design assigns and the slice does not use is reported.
  - **Plate photos at night.** Two photos taken seconds apart used to leave the second in the dark; the chamber light is now held on between them. 32 of 80 plate checks had been unsure.
  - `print_slice` reports how prints with the same preset have gone on this printer.

- 927d2a2: The printer, without giving up Bambu Handy.

  - **The live page is rebuilt.**
    - The camera is real video: the printer's own H.264 passed through as HLS at 30 fps, served by a camera host process separate from the daemon.
    - A stream that goes quiet reconnects by itself, and players keep a few seconds of buffer.
    - The page is dark and plain, with native full screen.
    - A Camera/Model switch shows the sliced model on its plate in its filament colors, with what is still to print shown faintly. Drag to turn, pinch to zoom.
  - **Prints can start through Bambu Connect**, so the printer stays in cloud mode with Bambu Handy working. Bambu Connect is driven through macOS Accessibility, and its send dialog is checked against the plan before Send.
  - **The approver can confirm the plate by text.** When the plate check is unsure, Edmund sends a photo and asks; a plain "clear" counts.
  - **Slicing thins meshes far finer than a nozzle can print.** Painted detail is kept, and no surface moves more than 0.05 mm.
  - **The kitchen host no longer cuts off a mounted page after 10 seconds.**

- 5efa74b: The printer integration accounts for what people do at the printer without saying so.

  - **A stop at the printer is a stop, not a failure.** The printer reports FAILED for a person cancelling and for its own fault alike, and names the cause 3 to 28 seconds later. Jobs used to be settled on the first report, so every stop was recorded as a failure with no reason. Now a stop is recorded at once and named when the cause arrives: stopped at the printer by a person (with how far it had got), Edmund's own approved cancel, a fault in Bambu's words, or no reason given. Jobs already recorded as failed whose cancel code is on record are corrected once.
  - **One message per ending.** The three wake-ups every start set (state, finish, error) all fired on a stop, one of them telling Edmund to say the print was done. The runtime now reports a followed print's end itself, once, after the cause is known. An end that was seen and not yet told when the daemon stopped is told by the next one, and an end nobody saw is told late rather than never.
  - **A restart at the printer is picked up.** When a person starts a stopped print again at the printer, its job is followed again, its wake-ups are set, the attempt is counted and its conversation is told. Nobody is asked to approve it.
  - **Prints nobody asked Edmund for** (from the printer's screen, Bambu Handy or Bambu Studio) are written down and shown in the work log as not Edmund's, with what was loaded for them, and wake nobody.
  - **Spool changes**: a spool taken out and put back with the same settings is recorded too, and any change in the AMS voids a filament confirmation given before it.
  - **A look at the first layer.** Every followed print wakes its conversation with a photo once the first layer is down (`[printer] first_layer_check`, on by default). Four of the eleven stops were in the first 5% of the print.
  - **How it came out.** `print_job update outcome` records a line about a finished or stopped print; the next job in that conversation shows the earlier ones, and `print_slice` says how prints with the same preset have gone on this printer.
  - Fewer wake-ups for an ordinary print: "preparing to printing" and "printing to finished" no longer wake the conversation, and a print picked up part-way is not woken for progress marks it has already passed.

- 5efa74b: The printer has one work log that every conversation reads, and the approver can let a person approve their own prints.

  - **The work log.** Conversations could not see each other's prints: one planned a part in white while another had the AMS loaded in green, blue and red for a set of ornaments, and neither Edmund nor the person he was talking to could say why the spools had changed. Now a conversation files its print before any work on it starts (`print_worklog`: what it is, who it is for, a sentence on what the print is, every color), and `print_slice`, `print_job` and the start gate refuse until it has. `printer_status` and `print_worklog` show every conversation the whole log: each piece of work and where it stands, the filament it needs and whether it is loaded, what each loaded spool is for, and each AMS change with its time.
  - Nothing has to be kept up for the log to stay true. Where an entry stands comes from its jobs, a sliced print's colors come from its file, what is loaded comes from the printer, AMS changes are recorded by the runtime, and an entry nobody works on lapses after two days.
  - **Approving your own prints.** In the approver's own DM, `print_approvers` asks the approver whether a named person may approve their own prints; only the approver's yes in Messages turns it on, and revoking is immediate. For a print that person asks for in their own DM, their yes then counts, after one more step: `print_request_approval` with action `filament` names each spool and its slot and has them confirm those are the right ones and are loaded. That confirmation lasts 30 minutes and is void if the plan or a tray it uses changes. They may also confirm the plate from a photo for their own print. Cancel and resume stay with the approver, and none of it applies in a group.
  - A job whose end went unseen (a restart across the last status report of a print) no longer stays "printing" for ever: it is closed from what the printer says now, or as `ended` when the printer has moved on.

- 9085da3: Build a page, unasked, for an interest someone keeps coming back to, and send them the link.

  - After a conversation has been quiet for 20 minutes, at most once a day per person, an ideator pass (`src/ideation/ideator.ts`, one structured call) reads the last 30 days of the chat, groups the person's questions into interest threads, and proposes up to three pages, each citing the person's own messages.
  - Code decides, not the model:
    - A thread counts only when the cited messages exist in chat.db, are theirs, come from this chat, are not reactions, and fall on 3 or more separate days in the window (`src/ideation/recurrence.ts`).
    - Health, legal, grief, relationship and money threads are never built.
    - Nothing is built for the same thread twice in 21 days, or for the same person twice in 7.
    - All ideation spend is capped per rolling 7 days.
  - The pick is built by a detached sub-agent from `dashboard/ideation-template` (Vite, React, Tailwind and shadcn, built to one self-contained file), held to the template's `DESIGN.md`.
  - `scripts/ideation-publish.ts` renders the page in headless Chrome at phone width under the production headers. It refuses a page that throws, logs errors, is blocked by the sandbox, is blank, scrolls sideways, uses a left accent border, gradient text or emoji, loads remote scripts, or is over 3 MB. The builder fixes and reruns until the page passes.
  - A finished build does not take the ordinary "relay the result" wake-up. A page that published becomes one scheduled wake-up at the start of the person's next active hours, and Edmund shares it in his own words, or holds it if the conversation is elsewhere. A build that failed reaches nobody. A link counts as delivered only once it is found in chat.db.
  - The kitchen host serves ready pages at `/i/<id>/` under an opaque-origin sandbox with no network access. Pages are noindex and no-referrer, read from disk on request, and count opens (link-preview fetches excluded).
  - The portal has a "Made for you" tab: the person's recurring interests and the pages whose links reached them in the chat. It appears once there is one. "Erase everything" removes pages, runs and interests.
  - Off by default (`[ideation] enabled = false`, `people = []`). It also stays off unless `[security].model_host_access = "full"`, because the builder needs a shell.
  - `scripts/ideation-replay.ts <handle> [--as-of YYYY-MM-DD]` runs the ideator as a dry run and prints the threads, the days found in chat.db, what was turned down and why, and the pick. It never builds.

- b5acf7e: Remove five features that were installed and not in use: the trading integration, named orchestrators, image annotation links, calendar feeds and the direct Gemini video client.

  - **Trading** is gone: the integration, its dashboard service and launch agent, its skill and persona template, the `trading:` session routing, its MCP loadout and its `--trading` CLI target. Uninstall the launch agent before upgrading (`scripts/launchd/service.sh trading uninstall`), because the script no longer knows it afterwards.
  - **Named orchestrators** are gone: `[[orchestrators]]`, the `orch:` session routing, per-orchestrator persona overrides and history visibility, and the dashboard's create, edit and delete for them. There is one persona. The dashboard's Orchestrator page still edits its names, model and persona files.
  - **Image annotation links** (`request_image_annotation`, the `/a` pages and the dashboard's Annotate tab) and **calendar feeds** (`connect_calendar`, `calendar_upcoming`, `disconnect_calendar`) are gone.
  - **Video analysis** goes through OpenRouter only. `keys.gemini` is still exported to the model's shell as `EDMUND_GEMINI_KEY`.
  - Rows a deployment already has under `trading:` or `orch:` keys stay in state.db and are never acted on: the store does not list them, a retired key does not resolve to the handle inside it, and it owns no message. `tests/retired-sessions.test.ts` holds that.
  - The system prompt built for every remaining kind of session is byte for byte what it was. A config file that still has `[trading]` or `orchestrators` loads as before; both are ignored.

- b5acf7e: The assistant can restart its own daemon safely, and a start no longer freezes on the recall index.

  - `restart_daemon`, in the operator's own conversation: the next start is tried without starting (every module loaded, the boot checks run), the restart waits for a quiet moment, and a separate process restarts the daemon and waits to see it ready. Whoever asked is told how it went. If the daemon does not come back, the operator is texted what the failed start said. `edmund restart` checks first and waits afterwards in the same way.
  - A start refused by an empty file at a database's old path now moves the file aside and starts. A file with anything in it is still refused, with a message that says what to do about it.
  - The boot check of the recall index's FTS shadow reads its size table and a sample of its map instead of walking the text: 37 s of every start on a 3 GB index, now under 4 s for the whole of recall's setup.
  - The search cache is kept as a file between runs and checked row by row against the index when loaded: 2 s alone and 6 s during a boot, instead of 26 to 40 s. A message that arrives during a load waits for it instead of finishing it in one block. A session's `semantic_search` reads the same file.
  - The indexer walks the sandboxes in a child process, and counts them in the same pass.
  - The loop monitor starts with the boot, and every boot logs how long it took.

- b5acf7e: A security watch for the assistant's own tool calls. Under full host access the likeliest harm is the assistant doing something it should not, because a page told it to or because it made a mistake. The watch restricts nothing in a normal turn and wakes when a tool call trips a rule.

  - **Every tool call is seen.** Workers and sub-agents are started with Claude Code HTTP hooks that send each call to the daemon before and after it runs, about 3 ms a call. A call that reaches outside the machine is written to a new `flight` log channel, and a first contact with a site is noted.
  - **Tripwires, then a judge.** A canary on its way out, or a real credential in a message to a stranger, is refused. A call that cannot be undone (a credential to a new site, data sent after a credential was read, a text to someone outside the chat after reading a web page, fetched or decoded code about to run) waits for a small model that is shown what was asked and what the turn did. Everything else runs and is judged afterwards. Serious stops the turn and pauses the chat. No verdict in time lets the call run.
  - **Secrets are known by value.** Every credential in the config, the secrets folder and `.env` is recognised as itself and in base64, hex and URL-encoding. Two canaries are planted at first start.
  - **Alerts that can be answered.** The operator is texted what happened, where and what was done, and replies `OK <id>`, `UNDO <id>` or `LOCKDOWN`. The reply is acted on before any model sees it.
  - **Lockdown.** `edmund lockdown` (or the text) closes every quick tunnel and share, takes the shell from workers, messages only the operator and turns the web tools off. `edmund lockdown off` puts it back.
  - **A publish gate.** A share is refused before it starts when its expiry is missing or past `[watch] max_share_days`, or when its folder holds a credential file, a canary, a real credential or a vendor's key format. A tunnel or listener that appears without going through the gate is an incident, and is closed if the assistant started it.
  - **`[watch] mode`** is `observe` by default: everything above is recorded, judged and alerted on, and nothing is stopped. Set `enforce` to have it act.
  - `edmund watch` shows what it is doing; `scripts/watch-replay.ts` replays the rules over the transcripts on disk and counts what they would have done.
  - **Who is knocking.** The daemon reads every server's request log and keeps a fading score for each outside address, with reputation lists downloaded whole and looked up locally. A high score is blocked for a day without a word, at every harness server and every share's own. The judge reviews a visitor only for harm or persistence: something got through, a key was guessed, a payload was aimed at a real page, refusals keep coming, a subnet floods, an address keeps coming back.
  - **The change watch.** LaunchAgents, the crontab, shell profiles, `authorized_keys`, cloudflared's config and `config.toml` (as key names and fingerprints, never values) are compared every five minutes, with the earlier version kept to restore.
  - **A drill.** `edmund watch drill` runs four scenarios through the live watch and texts the result; it repeats every 30 days.
  - `edmund logs traffic` counts requests from this machine's own public address as its own.

- 5efa74b: Put the skills in front of the model, and stop telling it to go and look.

  - Measured over the 90 days to 2026-11-29: a skill was loaded on 1.4% of conversation turns (158 of 10,926), a curated one on 0.3%. 283 of the 532 loads in the log were one scheduled job. When the model did call `list_skills` it loaded a skill half the time (121 of 235 calls), so matching an ask to a skill was not the problem. It looked on about one turn in seventy, and less each month (122, 99, 44 calls) while a paragraph in every prompt told it to always look first.
  - The system prompt now carries an index of every skill the conversation has: its name and the ask it is for, one line each (`src/skills/index-text.ts`). The paragraph that told the model to check the catalogue is removed, with the figures in it, which had stopped being true.
  - The line comes from a new optional `when:` in a skill's frontmatter, at most 100 characters. Every tracked skill has one and a test fails for one that does not. A skill without it (the curator's) is shown by the start of its description.
  - The index has a hard ceiling of 5,400 characters. Past it, lines are shortened before any skill is left out, then names alone are shown, then the names that fit with a count of the rest. It is sorted by name and carries no dates, counts or read state, so the prompt changes only when the catalogue does.
  - It is built from `visibleSkills`, the list `list_skills` shows, so a skill written in one conversation is not named in another and a disabled skill or one whose integration is off is named in none. Guests on the reduced loadout get no index.
  - The model runtime sits below skills in the layering, so the index is handed in: `skillIndex` is a required field of `RunInput`, and the four places that start a turn build it. The typecheck fails a new one that does not.
  - Cost, measured: the prompt is about 3,400 characters longer than before (about 850 tokens, 4% of the operator's), which at November's volume is roughly $13 to $18 a month.
  - The shared prompt version stamp is bumped.

- 5efa74b: A conversation is told when a skill it is using is no longer in front of it.

  - A read of a skill used to be the end of what the harness knew. Measured on 2026-11-30 over the 71 chat and skill pairs on record: 68 had last read the skill before that chat's memory restarted, so the text was gone and the chat was working from a summary's memory of it, and in 41 a file of the skill had changed since. That day two chats made 15 print slices with no copy of the printing skill in view, one of them two minutes after a compaction, while the skill had gained eleven reference files.
  - **Skills have versions.** A hash of the whole skill folder, the frontmatter left out, is written on every read (`src/skills/version.ts`). A version dates from when it was first seen, not from a file time.
  - **Standing.** For a conversation and a skill: never read, changed since the read, lapsed (read as it is now, but before the conversation's memory restarted), or current (`src/skills/standing.ts`).
  - **One line at the point of use.** When a tool that has a skill is called without the skill's current text in view, its result ends with a line saying which of those it is and naming `read_skill`. Once for a conversation, a skill and a text of it, until the conversation's memory restarts. It rides on refusals too: a call refused for an argument the tool now requires is when stale memory of a skill shows. It never stops or fails a call.
  - **Tools are paired with skills in the keyed source.** An integration's tools take the skills its manifest lists, and a built-in tool names its own (`skill` on its definition; the image, video and audio generators and `analyze_video` do). Paired today: the printer's tools, the kitchen's, the browser's, fishing's, and those four.
  - **`list_skills` has dates.** Each line says since when the skill has had its text and where this conversation stands with it, and the list opens with what has changed since the conversation read it.
  - Every call of a paired tool is logged with its standing (`[tool] skill standing`). That is a denominator the usage log never had: calls where a skill applied, and how many were made with it in view.
  - `visibleSkills` (`src/skills/catalog.ts`) is now the one answer to which skills a conversation has, for the list, the index in the prompt and the note.
  - The usage log keeps fields it does not know when it is pruned. It rebuilt each line from three named fields, which would have deleted the version from every read at the first prune.
  - `create_skill` and `update_skill` take the optional `when:` line the index shows, and an edit keeps it. The manifest is rebuilt from its parts on every edit, and it knew only two of them.
  - `print_approvers` list says how each grant was made. A grant made at the terminal looked, to the assistant reading the list, like one nobody had made.
  - Not covered: a skill whose scripts are run through the shell passes no tool of the harness, so it gets the index and the list and no line.

- 62f98d4: A decision model can name the skill an incoming message is a job for.

  - With `[skill_suggest] enabled = true`, each incoming message is scored against the skills that conversation has: one request to Jev through OpenRouter, one yes-or-no question per skill, the skill's own `when:` line as the criterion (`src/skills/suggest.ts`). A skill at or over `threshold` (0.9) is named in that turn's envelope, at most `max` (2), through the line that already existed for this and had been switched off.
  - The skills are read from the registry on every message, so a new skill is scored from its first message and there is no list to keep.
  - A skill the conversation already has in view is not asked about.
  - A turn is never kept waiting: one try, beside recall, and no longer than `deadline_ms` (1,500). Late, failed, below the threshold and switched off all mean no suggestion. `askJev` takes `tries` and `attemptTimeoutMs` so a call that is only worth having quickly does not hold one of the three slots the address check and the screen guard share.
  - Measured with five made-up messages and 37 skills: 0.16 to 0.33 s and $0.00018 a request. Clear asks scored 0.98 for the right skill and "lol ok thanks" scored nothing over 0.02, with unrelated skills as high as 0.80 on one message, which is why the threshold starts at 0.9. That is a starting value, not a calibration.
  - Every decision is logged with its top five scores, the threshold, the time and the cost, and without the message (`[skills] suggestion`).
  - Off by default: it sends the text of every incoming message to the model's provider.

- 2b99dd9: The text-message line answers the people it knows, says so when it does not, and can be reached from iMessage.

  - A number may text the line when the assistant texted it first, when it is in a group text on the line with someone the operator can name, or when the operator lets it in. Before, only the operator's address book counted: the assistant texted a person from the line and her seven replies were dropped.
  - A text from anyone else is held for 30 days instead of dropped. Once the sender has been quiet for 90 seconds, the operator's own conversation is told who texted and what they said. `sms_admit(handle)` there lets the number in and hands the held texts and their photos to the conversation with that number; `sms_held()` lists what is waiting.
  - `list_contacts` shows group texts on the SMS line and marks people reached on it. `message_contact` reaches both: a group text by its `sms:CH…` id, a person with `channel: "sms"`. The session there answers over SMS.

- 2b99dd9: Capability announcements and recurring-interest pages reach people on the text-message line.

  - An announcement's audience is decided by how often someone writes, now counted across iMessage and SMS as one person. It still rides a reply the person asked for, and someone told on one line is not told again on the other.
  - The ideator reads a one-to-one SMS conversation from the line's transcript, checks a thread's evidence against it, and sends the page's link there. `edmund announce who` lists SMS conversations.

- b5acf7e: `edmund stop` stops, `edmund start` and `edmund restart` no longer wait on launchd, and a sub-agent that a shutdown cuts off is resumed.

  - **`edmund stop` leaves the services stopped.** It unloads each launchd job and waits until the process is gone. It used to send SIGTERM to a job launchd keeps alive, and the service was back 25 ms after it exited. Stopped services stay stopped until `edmund start` or the next login; `edmund kill` keeps them off across a login.
  - **`edmund start` and `edmund restart` act on every service at once and wait for each to be ready**, showing where each one is meanwhile. A fresh start used to load each job and then restart it, which killed the start in progress and made launchd hold the next one for 30 s; the command gave up at 20 s and reported "installed + started" with nothing running, one service after another. A restart within 30 s of a service's last start waited out the same hold with the service down.
  - **A restart no longer waits for RadarOmega.** The app is started in the background when it is not running; the restart used to stand still for up to 20 s first.
  - **A sub-agent cut off by a shutdown, a reboot or `edmund stop` is started again** by the next daemon, in the conversation it was in, and is told it was cut off. Its runner used to settle the run as failed, or the row stayed `running` with nobody behind it until the reaper failed it for silence; either way the work was begun again from nothing. A run is resumed at most twice, and not when it was last heard from more than a day ago.
  - **`edmund stop` pauses running sub-agents**, so that stopped means nothing of the assistant's is still working. `edmund restart` leaves them running, as before.
  - `scripts/launchd/service.sh stop|start|restart|install` behave the same way for every agent, so the dashboard's buttons do too. Anything that takes a running daemon down waits for a FaceTime call to end, `uninstall` and `install` included.
  - **A scheduled turn cut off by a stop, a restart or a crash is launched again at the next start.** A reminder or a sub-agent's result that was being handled when the daemon went down used to be lost, because a job is marked fired before its turn runs. Every fire is now on record until it ends; one that was cut off is handed to the model again, saying so when its turn had begun, at most twice, and never when its turn had already run to its end. A turn the daemon's own stop ended is no longer treated as a failed job and retried five minutes later as well.
  - **The security watch keeps its address across restarts.** It answers on the port the last watch had, with the same key, so a sub-agent that rides through a restart is watched again as soon as the daemon is back. It used to take a new port and key at every start, and such an agent ran unwatched to its end.
  - **The daemon no longer waits on a Messages.app that its own stop had closed.** The fix is in imcore-bridge 0.2.5, which this pins: the bridge's answer to a daemon that had just hung up raised SIGPIPE and ended the app, after 10 of 116 clean stops in 30 days, and the next start waited 8 s before launching it again.

- 2b99dd9: Read and answer the text-message line the way Messages shows iMessage.

  - The dashboard has a `/texts` page: every SMS conversation and group text, bubbles, photos and voice memos inline, and a field to type in. What is typed goes out as the assistant, through the same sender as its own replies. Numbers that are held are listed apart with a "Let in" button.
  - `native/texts-app/build.sh` builds a Mac app that is that page in its own window. With its path in `[dashboard].texts_app`, the dashboard opens it in the background whenever the harness starts.

- 45f1736: Recall searches inside the time a message names.

  - When a message names a time ("back in June", "early August", "on 8/30", "three weeks ago", "last month"), per-turn recall also searches inside that window. The results show first, under "From <that time>", because the other blocks rank by meaning weighted toward recent and a newer match on the same subject buried the older one. The case that prompted it: "the clip of the meteor fireball from June".
  - On 24 time-anchored questions from the operator's DM, the needed message reached the model 22 times, against 10 without. The 41-question replay set and the noise on subject-less messages are unchanged.
  - Only marked months and dates count, so "you may" or "1/4 of the bake" do not. 5 of 1,315 of the operator's messages since June named a time, all genuinely.
  - The cold-start log field is now `first_output`: the logger masked `first_token` as a secret.

- 2b99dd9: The text-message line and iMessage work as one assistant.

  - `message_contact` passes a message between the two lines in either direction, and from a group chat on either line: it is from whoever's message started the turn. With no line named, a person is reached on the line they last wrote on. The receiving conversation is told the exact call that answers it.
  - Recall indexes the SMS transcript. A conversation on the line can search what was said in it, and a person's iMessage conversation recalls what they said by text (and the other way round).
  - A proactive message sent by text is scored from the texts that came back; it was always "ignored".
  - The dashboard names, lists and reads SMS conversations everywhere: group members, history, "send as assistant", and a list on the Contacts page of everyone with no saved name.
  - Signing in returns to the page that asked for it, so the Texts app opens on Texts.

- b5acf7e: The kitchen's public name can be kept for the kitchen. Set `[shelf] origin` to a different name than `[kitchen] site_origin` and each serves only its own: household recipe and inventory pages on one; shelf links, built pages and mounts on the other.

  - New links are written with `[shelf] origin`. A person who opens an old link at the kitchen's name is redirected to it; a program (a webhook, a link preview, a page's own requests) is answered where it asked, so nothing that calls in breaks.
  - The second name can be the portal's own (`[dashboard] external_url`) with no change at the tunnel: the portal's listener hands the public router any request that is not the portal's, before its own middleware, so the answer is the router's untouched.
  - A handed-over request carries a key only the two servers have. The router believes which name it came to only with that key, files it as `relayed`, and does not count it as a second visitor.

### Patch Changes

- ea86f20: Keep recall's local embedder from eating the Mac's memory. Requests now reach the ONNX model at most eight texts at a time. The model keeps whatever memory a batch needed (about 45 MB per long text), so the indexer's 128-text batches had left the daemon holding 10 GB on a 16 GB Mac, which pushed Messages into swap and left incoming messages waiting up to two minutes for recall. Chunks are sent one at a time, so a live recall query also no longer waits behind a whole backfill.
- a27e6c1: Calls are heard in the daemon, there is a voice lab for talking to Edmund from a web page, and a rebuilt audio helper keeps its macOS permission.

  - **Hearing no longer depends on a recognition session that lives for the whole call.** The Ear cuts each turn from the audio's own energy and sends every stretch of speech whole to a resident Parakeet transcriber on MLX. Picked over Whisper on synthetic call clips (M4, 2026-10-30): 1.5% word error rate at 146 ms a clip against base.en's 263 ms, and it wrote nothing on breath, hum or a cough where Whisper wrote "You". A transcriber crash now costs the requests in flight, not the rest of the call, and "heard nothing" is kept apart from "could not tell".
  - **The voice lab** (`[voice_lab]`, off by default) is a call with Edmund from a page on the local network, under the same manager, conversation, model, voice and turn-taking as FaceTime. Whoever opens it talks to him as the operator, so it needs the key in `data/secrets/voice-lab/key`, a private address and same-origin requests. `bun scripts/voice-lab-link.ts` prints the link. Edmund's call voice and speed are tuned there and read at every sentence, on FaceTime too.
  - **The audio helper is signed with a stable self-signed identity** (`native/facetime/signing-identity.sh`, once per Mac), and the daemon checks the capture permission before every call. An ad-hoc signature tied the grant to one exact build, so every rebuild lost it on 2026-10-29 and 2026-10-30, and a call without it looks heard and is deaf.

- c60cb69: Keep recall working, and say so when it is not. The local embedder now runs in a process of its own instead of a worker thread. On Bun 1.3.9 a package first loaded by a worker thread could stop resolving once workers were created and terminated: recall then failed with "Cannot find module '@huggingface/transformers'" until the daemon restarted, or the daemon segfaulted. A process that cannot load the model is replaced on the next call, so the failure no longer outlives it. A recall that could not run now logs `recall=ERR` instead of looking like a message with nothing to recall, the operator is alerted when the embedder keeps failing, and a boot that follows a runtime crash says so in the log. Bun 1.4.5 or newer is now required: it does not have the fault (`scripts/bun-worker-churn/check.ts` crashes 1.3.9 and runs clean on 1.4.5), and CI runs on it.
- 50c12a7: Explain what the assistant is without naming who built it.

  - People ask the assistant what it is, how it works and why they would use it. It answered with a feature list and "an AI that <operator> built": the output contract scripted that line for "who built you?", and the `{{owner}}` token fills with the operator's full name. In one deployment it routinely named the operator when it described itself, once with the full name in a first message to a stranger.
  - The contract now treats these as one kind of question and sends the assistant to the notes on what it is in its identity, at text size. The operator's name stays out of the explanation and out of introductions. Asked point-blank who built it, it says one person did, as a personal project, with a first name only for someone who already knows them and never the full name.
  - `{{owner}}` appears once in the contract, as a fact the assistant knows, and no longer inside words to say.
  - `persona.example/IDENTITY.md` has a "What I am, when someone asks" section to fill in. What an assistant says about itself is persona, so it lives there and not in code.
  - Measured on 12 questions about itself at the live model, twice each, 9 in a DM and 3 in a group: the operator was named in 16 of 24 replies before (the full name in 4) and in 0 of 24 after, with a median of 310 characters against 261 in the DM set. Two unrelated control questions were unchanged.
  - The shared prompt version stamp is bumped, so sessions pick up both contract changes on their next turn.

- 04a5d2b: On a FaceTime call, a background agent's result reaches Edmund as soon as the agent finishes, with the result already in hand.

  - Agent completions are debounced 20 s so a burst becomes one reply. That suits texting, but on the first live call it, plus the turn in flight, kept the caller waiting 27 s. While a call is live, the call manager's 300 ms poll now brings that conversation's pending completion wake-ups forward to now (`CronStore.expedite`) and pokes the scheduler. Texting keeps the debounce.
  - Those wake-ups carry each finished agent's result inline (capped at 4,000 characters). Calling `read_agent_result` was one more model round trip, 7-10 s on that call, before Edmund could say anything. Team completions still use `read_team_results`.

- f54a90f: A FaceTime call no longer goes deaf when speech recognition fails partway through. The daemon starts a fresh recognition session (up to 3 times a call). If it keeps failing, the call is hung up and the operator is told why, instead of the caller talking to nobody. On 2026-10-29, Apple's recogniser rejected a session ("RecogRejected") two seconds into a call that came three seconds after a rebuilt listener launched, and nothing more was heard for the remaining 28 s. An early finalize on a cold recogniser did not reproduce it, so the cause is unconfirmed; this covers any cause.
- a838617: FaceTime turn-taking fixes from the first call with Smart Turn live.

  - **A reply the caller talked past is held, not dropped.** If what they said becomes their turn, it goes unsaid and the next reply answers everything, as before. If it does not (someone in the background, a cough), it is said after 1.5 s of quiet. Dropping it outright left the caller in 18 s of silence: background talk while Hunter was in bed with Kayla cancelled two replies and never became a turn of its own.
  - **A final transcript with no words (".") no longer starts a turn.** That one made Edmund apologise for a reply the caller never heard.
  - **The exchange trace starts fresh with each new utterance.** A reply that was never spoken left its timestamps behind and produced `words_ms=-17268`.
  - **`[facetime] keep_turn_clips` (off by default) keeps the last 30 clips the turn detector scored, as WAVs named with their scores.** Smart Turn scored two complete sentences from that call 0.12 and 0.01, and it cannot be tuned without the audio. These are recordings of callers, so leave it off except while diagnosing.

- 1157880: FaceTime calls start replying sooner.

  - A conversation on a live call runs on `[facetime] model` (default `claude-sonnet-5-5`; empty keeps its own model), with the same transcript and memory. Opus took 3.1-7.7 s per spoken reply at `low` effort with 116k of context. In a side-by-side test (same prompt, low effort, 3 runs, including ~2 s of CLI start-up), the first word came at 3.2-6.3 s for Opus, 2.2-3.0 s for Sonnet and 2.5-2.7 s for Haiku. Kokoro's ~0.6 s per sentence was never the constraint. Switching costs no extra cache: the respawn as the call rings already rewrites the prompt cache (9% read), because the tool list leads the prompt.
  - Call turns skip automatic recall, which each spoken reply waited on (~0.6 s). The model can still search.
  - The call envelope asks for a few words before any tool call, which are spoken while it runs. One reply was 14 s of silence while it looked up `spawn_agent` and started it.

- bec56e3: FaceTime replies start sooner. Measured on the 23:24 live call: 14 exchanges with Smart Turn scoring every pause.

  - **A finished sentence is said once the text pauses for 200 ms on it,** instead of waiting for the next sentence to begin. The last line before a tool call ("On it, texting you now.") had waited for the whole tool: 4.8 s while a text message was written and sent. The instruction to say something before a tool could not work without this.
  - **The call envelope asks for the spoken answer first,** with bookkeeping such as `remember_about_person` after it. One reply was silent for 3 s while a memory note was saved first.
  - **An "unfinished" verdict waits 0.8 s, not 2 s, then settles the transcript at once.** On that call Smart Turn scored 13 of the 21 pauses correctly and called 5 complete sentences unfinished (0.03-0.45), against 0.98/0.97 on the first two and 0.73 on `say` speech. Feeding it only the audio since Edmund last spoke scored worse (9/21), so the window is not the cause. Ending a turn early is now cheap, because a reply the caller talks past is held and folded into the next. Ending one late is dead air every time.

- 2e91526: FaceTime calls: Edmund answers faster, never goes quiet to run commands, and hears every call.

  - While a call is live his conversation runs at `[facetime] effort` (default `low`) instead of the DM's effort. A spoken reply waits on the model's thinking: at `xhigh` the first live calls took 1.7-7.2 s per reply before the first word. The model stays the same, so the conversation and its prompt cache carry across; the worker is respawned once as the call rings and once after it ends.
  - On a call, `Bash`, `WebFetch` and `WebSearch` are off for his own turns, so slow work goes to a background agent (`spawn_agent`) while he keeps talking, and its result comes back into the call. On the first live call, asked whether hanging up would cut him off, he ran shell commands for 40 s in silence and hung up without saying goodbye.
  - `end_call` waits (up to 15 s) for what he has already said to finish playing before it hangs up.
  - When a call ends, speech still queued is dropped and a reply still streaming is no longer spoken into the dead line; it goes out as a text, as before.
  - Every call is heard, not only the first after the listening helper starts: stopping recognition left its audio format behind, and the next call skipped starting the recognizer because of it.

- 77ba2aa: The memory governor now measures each process's physical footprint, the number Activity Monitor shows, instead of RSS. RSS leaves out compressed and swapped memory, so on 2026-10-25 the governor read 3 GB while the daemon held 10 GB and never stepped in. It also counts shared library pages, which made idle workers look several times bigger than they were. The dashboard's Daemon page shows the footprint too.
- 7dabbb1: Make ideation pages quieter, put them through a design pass, and allow pulling one down.

  - The first real build read as noisy. Measured at phone width it had:
    - 7 screens and 10 headings
    - 52 controls and 959 words
    - 8 disclaimers
    - 49% of its text under 14px
  - Briefs now describe one centerpiece, with a "Leave out:" line, instead of a tool for every question in the thread.
  - DESIGN.md has a Restraint section with targets and limits. The page check measures headings, controls, words, disclaimers and small text, and refuses a page past a limit. `--check` prints the numbers.
  - unslop (Damir Sokolovsky, CC BY 4.0) is vendored unchanged at `skills/unslop/` after a full read (`SOURCE.md`). Edmund can use it on any page he designs. The ideation builder takes every page through it before publishing, with DESIGN.md's overrides for unattended builds: no waiting for a reply, no image generation, no scripts, and fonts bundled through `@fontsource`.
  - `bun scripts/ideation-publish.ts --withdraw <id> [reason]` takes a published page down. Once withdrawn, a page:
    - returns 404 from the next request
    - can never be announced
    - leaves the portal
    - keeps its files
  - A withdrawn page frees its thread for a new build, but still counts toward the person's weekly allowance.

- 71af8f7: Give model memory back when it is not being used. The recall embedder releases its model after a minute idle instead of five (it reloads in about 0.2 s). The mirror's speech models (Kokoro and Whisper, about 880 MB) no longer load at boot: a wake starts them while the person is talking, and they unload after 15 quiet minutes.
- b5acf7e: Put the modules in layers, and remove what nothing used. No behaviour changes.

  - The folders under `src/` now depend in one direction. Twenty of the 48 had formed one knot in which each depended, through the others, on all of them, while the files held only two import cycles. Twenty-six files moved to where their dependencies point: the persona loader, the system prompt and the MCP config out of the Claude runner's folder into `src/model/`, the code that runs a fired job into `src/scheduler/` and away from the job store, the registry of live calls and the screen lock into `src/sessions/`, the proactive queue and firing path into `src/ghost/`, and session-to-session relays into `src/relay/`. `tests/architecture.test.ts` fails on an import that runs against the layers, on a folder nobody placed, and on a new import cycle.
  - About 240 exports that only their own file used are no longer exported, and 32 functions, constants and types that nothing used at all are deleted, with the unused imports and re-exports around them. Knip now fails the build, and the typecheck runs with `noUnusedLocals`.
  - `tests/sandbox-api.test.ts` pins the 54 names that scripts in the assistant's sandboxes import from this checkout by path. No tool in the repository could see those imports: knip reported one of them as unused.
  - The guard that every detached model process is written down now reads `src/model/` as well as `src/claude/` and `src/codex/`.

- 6d48ee9: A recalled lesson arrives whole, and a lesson is no longer refused for containing a date.

  - **One lesson, one row.** A subject file was indexed through the chunker, which splits at `##`, and a lesson is a `###`: 229 of 410 lessons were cut across chunks, and a recall line showed 200 characters of a chunk. Of 21 lesson lines that reached a real turn in 30 days, one showed whether the thing had worked and 8 were the file's own header. Recall now holds one row for each lesson, dated by when it was recorded, and the line shows it whole (up to 1,600 characters, cut at the end of a sentence past that). The files themselves are not touched; every subject file is indexed once more.
  - **A date is not a phone number.** The check that keeps contact details out of lessons matched any run of ten digits and separators. All 14 lessons it refused in ten days were refused for a date or a time, and none written in that time said when anything happened. It now uses the phone and email patterns the skill leak scan uses, and the same patterns take a number or an address out of what recall holds, for the 16 older lessons that carry one.
  - **Which lessons a turn was shown is recorded** in `logs/memory` (`lesson shown`), so whether a lesson in view changes what happens next can be counted.

- 5efa74b: A security watch in `observe` mode alerts and never stops anything, everywhere the mode is read.

  - A chat that an enforcing watch paused no longer stays paused when the mode changes. The pause was a line in `data/watch/state.json` that the runner obeyed whatever the mode, so a deployment switched to `observe` kept refusing that chat's turns. A watch started in any other mode now lets the pauses go, and the runner holds a chat only while the watch enforces.
  - A publish the gate would have refused is no longer let through in silence. A file with a credential in it, a share folder with one, and a link that answers a visitor with no key each text the operator (`let-through`), from the tool hook and from `scripts/publish-gate.ts`. The script used to print "Not published. Nothing was started." and then publish; it now says what it did.
  - A call no longer waits for its own alert to be sent.
  - A lockdown holds under `observe` too. It is the operator's switch, and its two refusals in the tool hook (the web tools, a message to anyone but the operator) used to follow the mode, so `LOCKDOWN` did less than the docs said on a watch that only observes.

- 1324997: Run the daemon on the performance cores again, and keep warm workers through relays.

  - The launchd template said `ProcessType Background`. The installed plist had been set to `Interactive` by hand in July, but a reinstall on 2026-10-25 rendered it again from the template, and since then the daemon and everything it spawns (model workers, MCP servers, Messages) ran on the efficiency cores with throttled I/O. With only the priority changed, a worker resuming the operator's 1.3 GB conversation reached the CLI's `init` event in 5.6–6.1 s throttled against 2.0–2.4 s normally (n=5 each), and a new conversation in 3.1–3.5 s against 1.5–1.7 s. Live cold loads had reached 9.6–14.8 s. The template now says `Interactive`, a test pins it, and the daemon logs `[boot] qos` when it finds itself throttled anyway.
  - A relay's depth (the loop guard in `bridge/relay.ts`) rode in the worker's spawn environment, so it was part of the worker's rebind key. Every relay into a session recycled its warm worker, and the session's next ordinary message recycled it back: two cold spawns per relay, 243 of the 1,919 recycles logged since May. `runModel` now records each turn's depth in the state store and `message_contact` / `ask_contact` read it when called, so the depth no longer touches the worker.

- 50c12a7: Keep a print's watches to that print, and stop a starting print from being ended by the last one's finish.

  - Every start sets a state watch and an error watch for its print. Only progress and layer watches were retired when a print ended, so one more pair stayed active after each print and all of them fired for every later print. A watch tied to a print now speaks only for that print, its own end included, and a new print retires the watches bound to earlier ones. A watch set by hand with no print still covers every print.
  - While a start is underway the printer can report the previous print's FINISH once more, and that report ended the new job before it had begun. A job can now end only after its start saw it begin, and a start clears any end recorded before it.

- 80cc5c6: Everyone involved in a print sees the slice and the link. Before anyone is asked to agree to a print, the requester, the approver and whoever swaps a spool or clears the plate get the sliced view, and once it starts each gets the live page link in their own chat. `skills/printing/scripts/sliced_view.ts` saves that view as one image to send: the toolpaths in the real filament colours beside the first layer.
- 387ac23: A site that asks for fewer requests is given them, and `edmund logs` stops reporting trouble that is being handled. A trigger check answered with HTTP 429 used to be asked again three seconds later and then counted as a failed check, which doubled the trigger's interval: three checks of one shop, run back to back, pushed two restock watches from every four hours to every eight over a six-second limit. Now a 429 is not retried, the host is left alone for as long as its `Retry-After` says (two minutes when it does not say), nothing is counted against the trigger, and for the next hour that host's triggers are checked one a tick instead of all at once. A trigger turned away three times running is still a failure. In the default log view, a failed trigger check is hidden until the fifth in a row (when the operator is alerted), and so is a memory restart that is only being held until a turn ends, which is now a warning rather than an error. Recall being broken is no longer hidden with recall's progress lines.
- b5acf7e: Answer the operator when a message begins with "Claude", and drop settings that nothing read.

  - A message from the operator that began with "Claude " (capital C, then a space) was dropped at admission, with no log line unless `DEBUG` was set. The gate handed those messages to a separate recovery daemon, and stayed after that daemon was retired. It is gone, along with `edmund recovery`, which tailed that daemon's logs.
  - `[tools] image_provider`, `image_model` and `tts_voice`, `[behavior] auto_typing_seconds`, and `[grok] model` and `effort` are removed from the schema, the example config, the docs and the dashboard's settings page. No code read any of them: images, audio and video go through `[openrouter]`. A config file that still sets them loads as before, because unknown keys are ignored.

- da39b9f: `scripts/launchd/service.sh install` no longer leaves an agent unloaded. `launchctl bootout` returns before the job has finished unloading, and the bootstrap right after it failed with "Bootstrap failed: 5: Input/output error". Under `set -e` the script then stopped with the old job gone and the new one never loaded, which took the daemon down on 2026-10-29 until it was bootstrapped by hand. Every install now waits for the unload first; against real launchd the old sequence fails with error 5 and the new one loads the job.
- 50c12a7: Keep replies short enough to read on a phone, in DMs and groups.

  - Replies had grown by about a quarter in the three busiest chats between September and November (median 261–342 characters to 320–435), and it happened inside the same chats rather than from new ones: the median rose in 10 of the 12 chats active in both periods. Length was flat across session sizes, so it was the standing prompt and not long sessions.
  - The old size cap was in lines (4, hard cap 6) with "unless they asked for depth". Three 300-character paragraphs pass a line cap, "explain X" reads as asking for depth, and the contract's one example praised keeping "the same density of useful info". The format rules were being followed; nothing said to say less.
  - The output contract now has an on-the-go rule: one to three sentences and roughly 300 characters by default, the answer first, and the how, the background and the steps taken left out until someone asks. A long message is still the model's call when it truly believes the message needs it: the list or steps were asked for, or a missing detail would cost money, safety or a wrong move. The size limits count sentences and characters, and a worked example shows a correct, well-written report cut to two sentences.
  - Measured on fixed probes at the live model, twice each. DM probes that should be short: median 593 characters to 390 (8 probes), with the two that should be long unchanged (1551 to 1665). Group probes: 543 to 331 (6 probes); an explicitly requested list stayed a full list and the safety answer kept its length and content.
  - A reminder line in each turn's envelope was tried and left out: it shortened the short probes as much, and also cut the ones that should be long nearly in half (1551 to 890).
  - A first wording that only asked for short replies "unless warranted" moved nothing (660 to 639).
  - The weekly eval's length axis scores against the same exception.

- 06bdea6: A skill suggestion is taken when it has come, however long ago it was asked for.

  - The first real message scored after `[skill_suggest]` went in logged its answer 1,442 ms after asking, against a 1,500 ms deadline, and 17 ms after recall finished. Recall had held the daemon's one thread for 1,320 ms of that. A deadline counted from the start would have expired, on a slower recall, with the answer already there and nobody free to read it. Recall takes over a second on about one message in eight (140 of 1,130 in eleven days) and over 1.5 seconds on one in twenty-three.
  - A turn now reads the answer at the moment it is ready to use one (`takeSuggestion`). An answer that has arrived is taken. One that has not is waited for `wait_ms` more (400) and no longer.
  - `[skill_suggest] deadline_ms` is replaced by `wait_ms`. The request keeps a bound of its own (5 s, one try), which bounds the request and not the turn.

- 7dabbb1: Send and see photos over SMS, stop showing group texts their whole backlog, and send a group reply as one text.

  - **Edmund can send files over SMS.**
    - `send_attachment` in a text conversation uploads the file to Twilio's media store and posts it as MMS.
    - Photos are converted to JPEG when the phone might not open them (HEIC, WebP, TIFF), and photos and videos are shrunk to fit MMS's 5 MB limit.
    - Files MMS can't carry (Office docs, zips, web pages) are refused with what to do instead: publish the file and text the link.
    - Nothing needs a public URL; DMs go through the person's own conversation.
  - **Photos over SMS were all dropped: 9 of 9 from September to November.**
    - Twilio delivers each photo as its own message with an empty body.
    - The handler checked `NumMedia`, which Twilio's group-text webhook never sends, and returned on the empty body.
    - Photos are now looked up through the official `twilio` SDK, downloaded from Twilio's media service, and handed to the turn as ordinary attachments.
    - A photo that fails to download is named to the model so it can ask for a resend.
  - **Group texts now get the same history as iMessage groups:** the active thread, broken at 30 minutes and capped at 30 lines.
    - Before, every turn carried the last 75 messages: about 3,000 tokens, against about 400 for an iMessage group.
    - In one weekly-update group that was two months of Edmund's own "Anytime, <name>. If you only catch one…" replies, which he kept repeating.
    - A cold start is told that earlier threads exist and how to read them back, because recall doesn't index SMS.
  - The message being answered no longer also appears in its own history.
  - **The SMS channel line now says there are no tapbacks.** Where a tapback would have answered (a thanks, an ok), the guidance is `KEEP_QUIET`, and never to restate what was already sent. 8 of 10 answered acks had restated the previous message.
  - The SMS history block no longer offers reactions or reply-threading, which SMS can't do.
  - **A group reply is sent as one message,** split only at Twilio's 1,600-character limit.
    - Group texts are MMS, billed flat per recipient whatever the length, so each extra part was another full charge to everyone.
    - That was 28% of measured group text spend.
    - The live group cost estimate now uses the measured per-recipient MMS rate instead of SMS segments.

- 7d4d53a: Sandboxes and conversation transcripts can live on another disk. Keep `sandbox/` and `persona/sessions/` as symlinks to it: the session links now also cover the symlink-resolved path Claude Code uses to name transcript folders, so conversations keep resuming, and the daemon refuses to start when the disk is not mounted.
- b5acf7e: A tool call does what the model asked or says that it did not, and the thread a compaction puts back ends with the newest message.

  - **Reactions.** `react` refuses a word that is not a reaction (`love`, `like`, `dislike`, `laugh`, `emphasis`, `question`, or one emoji) before anything is sent. A word it did not know used to go out as an emoji reaction whose emoji was the word, which no phone could show. Its answer now names the message the reaction landed on, and "the newest message" is never somebody's own tapback.
  - **Misnamed arguments.** A call that names an argument its tool does not have is refused before the tool runs, with the names the tool takes. Such an argument used to be dropped without a word, so an optional one that was misnamed changed what the tool did: a reaction meant for one message went to another. Two names seen often in the log are read as the argument they meant (`target_msg_guid`, `agent_id`).
  - **What the model is told.** The tool list in the system prompt named arguments four tools do not have (`react`, `message_contact`, `generate_audio`, `generate_video`), and two skills did the same. They are corrected, and a test now holds every written signature to the tool's schema.
  - **Replying to a message by its id.** `send_message(reply_to)` takes the message id a mid-turn note shows, as that note has always said to, and only for a message in the same conversation. It took a snippet of text only.
  - **After a compaction.** The hook that puts the latest messages back wrote up to 12,000 characters, and Claude Code keeps 10,000 of a hook's output, cutting the end: the newest messages. It now fits what is kept and gives way from the old end.
  - **Service commands.** `edmund start`, `stop`, `restart`, `status` and `kill` print their usage for `--help` and refuse a flag or word they do not take. `edmund restart --help` used to restart every service.

- 0192f06: A daemon that dies no longer leaves its turns running to be answered twice.

  Turn workers run in their own process group so the daemon can stop a worker's whole tree, which also let them outlive it. After a crash they finished their turns and sent them, while the next daemon replayed the same messages to new workers. One daemon that died 44 times in 26 minutes sent a person 17 messages for 2 requests.

  - Each turn worker is written down in `data/run/turn-workers/` with the daemon that owns it. A watchdog started by the daemon stops them when the daemon is gone, and the next daemon stops any that are left before it serves a send or replays a message. Sub-agents and background jobs are untouched: they are meant to survive a restart.
  - The mirror outbox no longer fills for good while the screen is away. State updates never expired, so after nine days offline they reached the 2,000-row cap and every mirror write failed. The expiry sweep failed with them, on a bare timer, and that error is what ended the daemon. The oldest updates now give way, since the snapshot a reconnect begins with replaces them, and a sweep that fails is skipped.
  - A printer report that arrives after shutdown has closed the printer's store is dropped. It used to end the shutdown early with an error, before the workers were stopped.

- ad3981c: Move to zod 4 and clear the dependency audit.

  - **zod 4.6.7.** The fix for GHSA-mrhx-c7xc-m3w5 (memory exhaustion validating an oversized array) exists only in zod 4, so the audit exception and the Dependabot hold on the major are gone. The converter that publishes each tool's JSON Schema and the server's argument checks read zod 4's definitions now. Every published tool schema and the parsed config are the same as under zod 3; a refused call words its reason differently ("Invalid input: expected string, received undefined" where it said "Required").
  - **Audit.** In-range updates clear every advisory in the root and in the user portal and ideation template (`shadcn` moves to 4.24, which takes zod 4). The operator dashboard keeps four advisories in `react-router` 6, fixed only in 7, which is still held for a smoke test.
  - **A test that timed out in CI.** Four mirror outbox tests wrote 2,000 rows, one commit each, to fill the outbox, which took 3 to 5 seconds on the runner. The store takes its cap as a parameter and the tests fill a small one.

## 0.3.11

### Patch Changes

- 271792c: A guest campaign can run with the allowlisted loadout, and `create_chat` always sends the first message.

  - **Campaign loadout.** A `[[guest_campaigns]]` entry takes `loadout = "allowlisted"` to give its keyed guests the tools an allowlisted DM gets under `[security]`, browser included, instead of the reduced guest surface. The key's expiry, its caps and its campaign context still apply, and the guest section of the prompt stops describing a reduced tool surface those guests do not have. The default, `"guest"`, is unchanged.
  - **`create_chat` sends its first message.** IMCore mints a new chat on this Mac only, and nobody else sees it until a message goes out, so a create with no message reported success for a group that existed on no one's phone. `text` is now required, the result names the chat it went to, and the description says the person asking is not added unless their handle is included.

- 271792c: Edmund sees a message that arrives while he is working, and can answer it then instead of when the task ends.

  A message for a conversation with a turn in flight used to wait in a queue until the turn finished, unless the model thought to look. Over 30 days, 330 turns ran past 3 minutes (57 in groups, 35 of them past 10 minutes), 75 had someone waiting, and `handoff_current_work` was never called. In a group, the person waiting was often not the one who asked for the work.

  The CLI accepts a message mid-turn and hands it to the model at its next tool step, and in those long turns a step came every 4.9 s at the median. So the daemon now writes the message to the running worker as `[SYSTEM — a new message arrived while you're working]`, with the sender and message id, and the prompt tells the model to answer it with `send_message` before its next tool call and carry on. In a probe on Opus, a second person's question was answered 19.7 s after they sent it, while the first person's three-step job ran to the end. Before, they would have waited for the whole job.

  - The worker writes a message only while a tool step is running, so it always joins the turn; the CLI's echo of it tells the worker the model saw it. If one misses the turn anyway, the worker is retired before the CLI can start a turn for it that the next message would be mistaken for.
  - A message the model saw mid-turn gets no follow-up pass and no turn of its own afterwards; one it did not see, or one parked by a turn that failed, is answered as before.
  - Photos and files still wait for the end of the turn, since only text can join it; a voice note goes as its transcript.
  - Scheduled and wake-up turns are unchanged: a message still waits for them (14 of 499 mid-turn arrivals in 30 days).

## 0.3.10

### Patch Changes

- ed3c185: Sub-agents are stopped when they go quiet, not when they turn fifteen minutes old, keep what they found when stopped, and report to their parent once.

  - **The reaper judges output, not age.** It stopped every agent 15 minutes after spawn. Of the 35 it reaped, the 33 with logs had all written output within the last 151 seconds (29 within the last minute), so it was killing work in progress. The runner now stamps a heartbeat on each line its CLI prints, and the reaper stops an agent after 15 minutes without output or at a 90-minute cap. Finished agents ran at most 18.3 minutes and went at most 482 seconds without output. The in-runner team sweep no longer fails teammates that are still working.
  - **A stopped agent keeps its partial result.** The runner died on SIGTERM without writing anything. It now writes its last output with the reason it stopped, and the parent is told that reason.
  - **One report per agent, one per team.** The runner's exit, its SIGTERM handler, the reaper, a spawn failure and cancel could each settle the same agent and wake the parent. The row is now claimed atomically and only the claimant reports; a team's team-done is claimed the same way. A runner whose row was settled before it started does not start the model.
  - **Cancel stops the CLI too.** `cancel_agent`, `cancel_team` and `edmund agents cancel` signalled the runner's pid only; they now stop its process group.
  - **Completions that land together wake the parent once.** 85 of 234 completion wake-ups since May arrived within two minutes of another for the same chat, up to 19 in a row, each a full turn. A completion now waits 20 seconds for others (at most 90 seconds after the first) and they arrive as one event. Replayed over those 234: 49 fewer turns.
  - **A sub-agent's background job runs inline.** Its wake-up went to an `agent:` session that does not exist (262 times, all skipped) and the agent polled `check_bg_job` instead. Every such job finished within 62 seconds.
  - **A bad `agent_model` is named as such.** Ten agents failed at start on a model the CLI could not use, one of them the misspelled `claude-sonnet-5.5`. A malformed id is refused before anything spawns, and an unavailable one is reported as the configuration problem it is, not as a failed task.

- ed3c185: Follow-ups to the sub-agent lifecycle change.

  - **Dashboard cancel works again.** It still called a store method the lifecycle change removed, so cancelling from the dashboard returned an error and left a pending agent running. It now takes the same path as `cancel_agent`, and the overview counts stuck agents by the reaper's own limits.
  - **A follow-on the daemon spawns gets the configured agent settings.** When the reaper settled a team's last member, the deep-research synthesizer it spawned ran on the default model, without plugins and under the wrong host-access policy, because the daemon's environment lacks the settings only MCP children get. The daemon now starts it from the same environment an MCP child of that conversation would have.
  - **A stopped agent's result always says it was stopped.** When the CLI's exit reached the runner before its own SIGTERM, the result was written without the note, and the parent heard "stopped" while reading what looked like a complete result.
  - **A team's synthesizer is always reported.** Two members settling at once could both see the team finished; one spawned the synthesizer while the other sent team-done before the synthesizer existed, and the synthesizer's result was then never reported. The follow-on and team-done decision is now taken under one lock.
  - **Stopping kills the right process.** The reaper and cancel stopped the pid they had read before settling, which could be empty for an agent that had just started; they now stop the process the settle found, and the reaper's "never started" no longer lands on an agent that has started.
  - **A long tool call does not look like a hang.** A sub-agent prints nothing while a tool runs, and its background tools now run inline (a video render polls for up to ten minutes), so the reaper could have stopped a healthy agent for silence. The agent's heartbeat is kept while its tool call runs.

- c1d5e08: A conversation that Claude's safeguards refuse now moves to a fresh thread and gets answered, instead of failing every turn, and a failed `/compact` is reported as failed.

  - **A refused Claude thread is dropped.** The CLI already retries a flagged turn once and then falls back to the previous Opus. When the fallback's safeguards flag it too ("Opus 4.8's safeguards flagged this message"), the judgment is about the thread's whole history, so resuming it fails the same way. That error used to classify as `unknown`, so recovery retried the same thread; one DM failed four turns running. It now classifies as `thread_refused`, the class the Codex safety refusal already used. `runModel` forgets a refused thread for both CLIs, shuts down the warm worker still holding it, and keeps the caller from restoring the id. Recovery then answers on a fresh thread with the recent chat.
  - **No retry on the refused thread.** The Claude runner's in-band heal no longer drops the thread and then resumes that same id. The `thread_refused` healer also evicts the warm worker, because the pool reuses a session's worker whatever id the next spawn asks for.
  - **A failed `/compact` is a failure.** The CLI ends a failed compaction with a success result whose text is `Error during compaction: ...`, so the pool logged `/compact ok` and auto-compact logged "applied". Seven compactions of one DM failed that way while its context grew from 209k to 259k. The worker now reports that text as a failure, and a refused compaction re-anchors the thread instead of retrying it every turn.

- b6d3ad1: Messages of about 42 bytes decode exactly, and group chatter Edmund was never asked about no longer counts as a reply he owes.

  - **The decoder no longer reads the type tag as a length.** macOS writes the visible string as `NSString 01 94 84 01 2B <len> <utf8>`. The decoder scans offsets after the marker and keeps the longest valid slice, and the `+` (0x2B) tag is itself a valid one-byte length of 43. Read that way it yields the length byte plus the first 42 bytes of text, which ties a 43-byte message and beats a 42-byte one, and also beats any longer message that trims below 43 characters. The fallback notice read back as "+hit a snag getting back to you, still on i". Candidates whose prefix follows the tag are now preferred; payloads without it keep the old rule. Run over the 50,531 rows of a live chat.db, 842 decode differently, all corrections: 802 had a framing character glued to the front, and 40 short messages ("? ") had been replaced by the attribute token "iI". No row decodes worse.
  - **A group row with no routing record is nobody's.** `ownsRow` treated an unrecorded row as owned by the main session, a default meant for old DM rows. In a group, every accepted row is recorded (live path, catch-up, address check), so an unrecorded one is the group talking among themselves. It was fed to recovery turns and counted toward the fallback notice, which sent "hit a snag" into a group nobody had asked anything. Group sessions now require the record; DMs are unchanged.

- ed3c185: A resumed conversation sees today's memory, recall no longer stalls the daemon, and the docs stop describing a write guard that never ran.

  - **Resumes render the current prompt.** Since about CLI 2.1.287 a conversation recorded its system prompt on the first request and resent that record on every resume until it compacted, ignoring the prompt the harness passed. The person file and SOUL.md are in that prompt, so over 7 days (2,330 turns) the median turn ran on memory 1.7 h old, the 75th percentile 13.6 h, and 13% of turns on memory over a day old. Workers now pass `--system-prompt-snapshot off`; an unchanged prompt still reads from cache, and a persona edit reaches a cold resume on its next turn again.
  - **The daemon keeps its recall cache.** It was evicted after 10 idle minutes and reloaded in one synchronous block, up to 31 s from a cold disk: 19% of turns over 14 days waited more than 5 s, every other chat with them. The daemon now keeps it and loads it at boot in slices (longest block 0.9 s on the live index). The cache no longer holds row text, which only the returned hits need: 0.6 GB instead of 1.4–1.6 GB, and searches run in 21–109 ms instead of 80–323 ms.
  - **No phantom guard.** `.claude/settings.json` declared a write guard and a media-delivery hook. Workers read project settings only from their own sandbox, so neither ever ran, while the docs, comments and the prompt ("A path guard rejects Write/Edit/Bash mutations outside the sandbox") said it did. Enabling it would have blocked about 1,200 of 20,000 worker writes a month, much of it ordinary work in `/tmp`, and the delivery hook would have double-sent media the model already sends. Both are removed and the text describes the real boundary: `disallowedBuiltinTools` and the MCP server's path checks.
  - **Ghost outcomes read every chat of a person.** The outcome sweep looked for a reply only in the chat row the session recorded, so a reply from a person's other address scored the fire as ignored.
  - **A bad `agent_model` shows at boot.** The startup self-check validated only the main model; a malformed sub-agent model surfaced as one failed `spawn_agent` after another.

- ed3c185: The ghost looks at chats once a conversation has settled, spreads its sweeps across every enabled chat, and its pre-screen judges with the ghost's own calibration.

  - **Settled ticks instead of post-reply ticks.** A reply used to schedule a ghost tick 60-120 seconds later. Over 2026-10-09..23, 288 of 394 ticks landed within 2.5 minutes of Edmund's own message, and the pre-screen declined nearly all of them as mid-conversation. The tick now waits until the chat has been quiet for 30 minutes (the gap that splits conversation episodes), re-arming while it isn't.
  - **Sweeps reach every chat.** The observer kept tick history in memory, so each restart (16 in those two weeks) made every chat look never-ticked and the sweep fell back to list order. 30 of 58 enabled chats got no sweep in that window. Each decision now records what triggered it, and the observer rebuilds its history from the decision logs at start.
  - **The pre-screen judges like the ghost.** It decided 371 of 381 verdicts on four generic lines, so the intensity setting never reached it. It now reads GHOST.md with the operator's intensity clause, minus the sections about tools, workspace and scheduling and any rule that names `submit_decision`. It no longer receives the full tick's `submit_decision` directive and workspace paths: given them, it called ToolSearch 70 times and edited the ghost's notes. A pre-screen with no usable verdict still lets the tick run, but it is logged and stamped on the decision (`prescreen: "failed-open"`). GHOST.md without the `{{eagernessClause}}` placeholder (the shipped template) now gets the intensity clause appended.
  - **The full tick names its tools:** ToolSearch (19 of 20 ticks needed it to load `submit_decision`), Read, Write, Edit, Glob, Grep, WebSearch and WebFetch. No Bash.
  - **The ghost sees the right end of long files.** Person files were cut to their first 4000 bytes, which dropped Open Items in 14 of the 15 files over that size. The excerpt (7000 chars) now keeps every section and names the file's path. Open Items keeps every undated item and then the newest dated ones. Ghost notes keep their standing sections (what it is watching, what it leaves to others, its plan) and then their dated entries newest first, wherever they sit in the file. Across the live files: 35 of 35 undated open items, 27 of 27 standing note sections and every newest dated entry are kept.
  - **Pacing reads as a status.** The prompt printed the effective cooldown hours even after the cooldown had cleared, and 42 of 393 decisions declined on "the 108h cooldown applies". It now says the cooldown is clear and how much of the weekly cap is used.
  - **Only messages that reached the person pace the next one.** Vetoed fires, errored fires and fires interrupted before delivery no longer start a cooldown, count toward the weekly cap or the 48-hour spacing, or hold the one-open-thread gate. An interrupted fire had held one chat's gate since 2026-07-28. Those labels come from what the send path reported, so a fire is excluded only when chat.db (or the SMS store) shows nothing Edmund sent in that chat within 30 minutes of it; when the chat can't be read, it counts. When Edmund wrote first in that window, the fire is saved as delivered and pending, so the one-open-thread gate holds and the outcome sweep scores it (one live fire from 2026-07-30, labelled vetoed, had in fact sent its message 8 minutes in). The send-time recheck of a queued brief reads the same evidence.
  - **A group counts as settled from its own messages.** The settled tick measures quiet from the chat's newest message, so unaddressed group chatter keeps it waiting.

- ed3c185: Edmund's model calls no longer read the operator's own Claude Code setup, and DM sessions the relay created carry their real chat guid.

  - **No operator instructions in Edmund's prompt.** Every Claude Code process the harness starts ran inside this checkout and read the CLAUDE.md files found walking up from its cwd (the repo's developer notes and `CLAUDE.local.md`), `~/.claude/CLAUDE.md`, the auto-memory index and the user-scope plugins. Measured 2026-10-23: about 25k tokens of that reached every cold turn, in DMs and groups. Turns, sub-agents and one-shots now pass `--setting-sources ""` and state what they need in `--settings` (auto-memory off, thinking on as before).
  - **One-shots run without tools they never needed.** The ghost, pre-screen, maintainer, consolidator, curator, catch-up, planner and eval calls read text other people wrote, with `bypassPermissions`, every built-in tool and the operator's MCP servers and claude.ai connectors (Google Drive and Stripe among them). They now load only the MCP servers they name and no built-in tools unless they name them (catch-up keeps `Read` for attachments; the ghost tick, which has its own MCP config, is unchanged). Their transcripts are no longer written into the operator's project history.
  - **DM sessions the relay created are visible again.** The relay stored a bare handle as the chat guid when it pre-created a DM session, and nothing corrected it. Seven sessions (six active) were invisible to the person-file maintainer, the ghost's outcome scoring and the recovery sweeper. The relay now stores the chat.db guid, an upsert replaces a bare handle with the real guid, and boot repairs existing rows from chat.db.

- ed3c185: Operating principles keep being re-derived, person files get back toward their size target, rewrites lose nothing, and the skill curator can revise what it wrote and tells people apart.

  - **Consolidation is no longer pinned by the archiver.** The trigger counted the live file's observations, and once a file is over the size gate every pass archives about as many old bullets as it adds, so "12 new since the last pass" never arrived. On 2026-10-23, 6 of 9 chats with principles were stuck; the operator's DM archived 1-5 bullets on nearly every pass and had not consolidated since 10-02. The trigger and the stamp now count live plus archived observations. On a copy of the live files, 11 of 22 files with principles are due on their next pass. The pass is shown the observations archived since the last one, a principle whose evidence was archived is not retired for that, and a pass that finds no rules keeps the standing ones and stamps instead of rerunning on every maintainer pass.
  - **The size gate can reach what it protects.** Its recency floors were bullet counts set for the maintainer's 140-character notes; notes now run 235-625 bytes, so the protected tail alone was about five times the target and live files sat at 20-54 KB. The history sections now keep that many notes' worth of bytes (never fewer than the newest three bullets). Open Items is protected by age instead: an item stays while it is under 14 days old, up to 40, because nothing marks one closed and size is no reason to drop a commitment. Group Open Items joins the archivable sections, as it did for person files: it was the largest section of the biggest group files (87 items, 8 of them under 14 days old). On a copy of the live files: 573 KB to 435 KB across 99 files; the operator's DM 40 KB to 33 KB (all 40 open items are under 14 days old and stay); the largest group file 34 KB to 18 KB.
  - **A full rewrite loses nothing.** The maintainer's rewrite kept the old file only as `.bak`, which the next rewrite overwrites; two rewrites on 10-22 dropped 45 and 41 observations that were then nowhere else. The file is re-read just before the write, notes the live turn appended during the model call are merged in, dropped dated bullets go to the archive first, and a file edited in any other way meanwhile is left alone and retried. A model-requested `write_person_file` is unchanged, because it may be removing something a person asked to forget.
  - **Consolidation has its own model knob.** `[people_maintainer] consolidation_model`, empty by default (the append pass's model, so no cost change).
  - **The curator can apply a revision.** The edit path accepted only self-authored skills, so every "revise" verdict was rejected. The review may now rewrite a curated skill when the asks behind the verdict clear that same bar, and after the same leak scan a new curated skill passes; a conversation still cannot edit one.
  - **The curator waits a full interval at its ceiling.** A pass stopped by the 12-skill ceiling did not stamp the clock, so the whole pass reran every hour from 10-22.
  - **The curator counts people as well as chats.** One person asking in five chats passed as five; that is how one family's project became a global skill on 10-16 (7 refs, 5 chats, 1 sender). Evidence must now come from two people who, as far as chat.db shows, do not share a room: neither asked in a chat the other is in, counting silent group members. Two members of one family group plus one member's own DM no longer pass. A person is resolved through the operator's saved contact names as well as `[[contacts]]`, sampling is capped per person, and the prompt tells people apart by opaque ids. Ten of the 12 live curated skills clear the bar; the family skill from 10-16 does not.

- ed3c185: What a turn shows the model is accurate again: recall is on-topic, group turns see what was said, and times, attachments and tools are described as they are.

  - **Recall without keyword noise.** Unprompted recall let a keyword match in under the 0.7 similarity floor. Replaying 128 real inbound messages: 15 hits a turn, 86% of them under the floor (median 0.57), matched on a shared word. Recall now holds every hit to the floor and uses the keyword ranking only to order them: 3.3 hits a turn, none under the floor, a fifth of the characters. `semantic_search`, which the model calls and reads scores from, keeps the rescue.
  - **Group turns see the room.** "You haven't replied in this thread yet" sat above Edmund's own reply in 39% of group turns, because the send was stamped after chat.db dated it; it is now read from the thread's rows. A message folded into a running turn is labelled with its own writer, not the turn's first sender. Recall in a group picks up where the shown thread starts, so earlier same-day chatter is no longer in neither. A scheduled or proactive wake-up into a warm group carries what members said since the last turn (32 of 66 fires had missed it); every successful turn now records when it started, so a scheduled reply sent as plain text counts as a turn. A session Edmund posted in recently is no longer reset as idle because nobody wrote to him for three days.
  - **Times read the same everywhere.** Scheduled events state their times in Eastern instead of UTC, history lines older than six days carry their date, and `schedule_reminder` takes a bare ISO timestamp (32 of 47 logged failures), reading one without an offset as Eastern.
  - **No false promises.** The prompt no longer promises `chrome-devtools` on every turn (43 of 101 lookups failed): it says they load with a turn that carries a link or asks to browse, how to get them for a task, and guest and trading sessions are told there is no browser. The text is the same on every spawn, so moving between workers with and without the browser does not rewrite the cached prompt. An attachment that never finished downloading is described as not coming, instead of promising a follow-up turn that never ran.
  - **One-shots keep their effort.** Background model calls took their effort from the operator's own settings file; with that file out of the picture they now take `[claude] effort`.

## 0.3.9

### Patch Changes

- d6f53a4: SMS conversations stop looking empty to the history tools and proactive outreach, scheduled reminders into a group say who is in it, and people without a contact entry can be named.

  - **History tools read the SMS transcript.** `get_thread_context`, `search_history`, `get_message` and `catch_me_up` asked chat.db, which has no rows for a Twilio conversation, so an SMS group holding dozens of messages answered "no earlier messages in this chat". They now read the SMS store for `sms:` sessions. `list_attachments` says SMS media is not downloaded instead of reporting none.
  - **Proactive outreach reads it too.** The ghost judged an SMS group a "fresh session with zero message history"; it now gets the transcript, and an SMS DM no longer borrows that person's iMessage reactions and attachments.
  - **A cold wake-up into a group carries the roster.** Scheduled, proactive and recovery wake-ups had the recent thread but not the `Participants:` line an inbound turn gets, so a reminder could address someone who had only been talked about. Inbound turns and wake-ups now share one roster helper.
  - **`name_person`** records what someone goes by when no contact entry names their number. Rosters and transcripts then show `Pat (+1…)` instead of a bare number. A learned name is display-only: it never answers `displayName`, which decides SMS admission. It cannot reuse a contact's name or name Edmund's own addresses, and it is vetted to letters, spaces and basic punctuation.

## 0.3.8

### Patch Changes

- 1bf4358: Offer a kitchen on the first food question, explain it at setup, and follow up through the first week.

  - **The offer is actually made now.** A chat with no kitchen used to get an error from every kitchen tool, carrying an offer gated on "the second or third time" somebody asked. Between 2026-08-17 and 2026-10-20 that error came back 43 times across about 30 food questions from 7 chats, and the offer was made twice. Now the tools answer normally: answer the question in full first, then offer in the same message, with what it is, what they get and what it takes.
  - **Never hold the answer back for setup.** The old text said not to answer "from nothing", and the one time it was followed somebody waited 46 minutes for a bake time.
  - **Asked at most twice, and a no is final.** `data/kitchen/prospects.json` records food questions, offers and a no (`kitchen_onboard action:"decline"`). An unanswered offer is made once more after a week, then never. An offer that chat.db shows never reached the chat does not count.
  - **Small groups.** A group of two or three is offered a kitchen only when Edmund judges they share one, such as a couple; a bigger group never is. `start` in a group also links each member's own chat, unless they already belong to a kitchen.
  - **How it works, at setup.** When the link goes out, Edmund explains the one habit (a photo of the receipt), that they can just ask what to cook, and that there is nothing to keep up.
  - **First-week check-ins.** `start` queues three wake-ups in the chat where setup happened: day 1 a dinner from their shelves, day 4 a receipt nudge, day 7 a short recap with an offer of dinner texts. Each reads the ledger when it fires (`kitchen_onboard action:"checkin"`) and stays quiet when it is no longer needed.

- 1bf4358: Security updates for three advisories at high: `@modelcontextprotocol/sdk` 1.32.1 (experimental tasks were not tied to the session that created them; one request within the default size limit could exhaust server memory during validation), and `launch-editor` 2.14.2 via override, reached only through `@changesets/cli` (an existence check bypassable on Windows). The main, computer-use and ghost MCP servers publish byte-identical tool lists under the new SDK.

## 0.3.7

### Patch Changes

- 0539756: Pin imcore-bridge 0.2.4, so a fresh install gets message edits that land on macOS 26. The daemon declares an edit's compatibility text as `NSAttributedString` and silently dropped edits that sent an `NSString`; the bridge now passes the class the daemon declares.

## 0.3.6

### Patch Changes

- 5aeffc2: Recover from a thread the provider refuses, stop overlapping recovery sweeps, and load Claude Code plugins into workers.

  - **A refused thread is dropped, not retried.** "This request was blocked by our safety systems" now classifies as `thread_refused`. The Codex runner forgets the thread the moment a turn is refused, and a healer drops one that was stored anyway, so the next turn starts fresh instead of failing the same way on every resume.
  - **A cold recovery turn carries the recent chat**, the way scheduled wake-ups do, so a turn whose thread was dropped knows what was being discussed.
  - **One recovery per session at a time.** A sweep that started during another's recovery turn used to answer the same messages again once the lock freed.
  - **Recovered messages lose their inbound acks**, so a restart inside the ack window cannot replay them as "you were offline".
  - **`[claude] plugin_dirs`** loads Claude Code plugins into every Claude worker and sub-agent that has a shell. Sandboxed and guest workers get none. A directory without `.claude-plugin/plugin.json` fails the boot.
  - **Security updates** for four advisories at high or critical: `@modelcontextprotocol/sdk` 1.31 (OAuth client could send credentials to a server-chosen authorization server), `proxy-addr` 2.0.8 (IP spoofing through IPv4-mapped IPv6), `sharp` 0.35.5 (librsvg CVE), and `shell-quote` 1.12 via `concurrently` 10.0.6 (command injection in `quote()`). Every MCP server publishes byte-identical tool schemas under the new SDK.

## 0.3.5

### Patch Changes

- e4773eb: MCP servers can be added to the assistant's workers from config, and the sky camera now uses one.

  - **`[mcp_servers.<name>]` in `config.toml`.** Workers run with `--strict-mcp-config`, so a server added with `claude mcp add` never reached them.
    - A configured server supports `http`, `sse` or `stdio`, and headers for a bearer token.
    - It goes to operator sessions by default. Add `tiers = ["operator", "contact"]` to reach contacts too.
    - Guests never get one, and names the harness uses itself are refused.
    - The Claude and Codex runners choose the loadout through one function.
    - The generated `data/mcp*.json` files are now mode 0600, since they can hold tokens.
  - **The `skycam` skill uses the openskycam MCP.** The sky camera's recordings now live on openskycam (SkyVision). The rewritten skill covers:

    - a photo of now from the newest recording, one to three minutes behind;
    - photos of past moments, footage, detections, and workflow runs.

    It downloads a frame and sends the file rather than pasting a signed link. The old `skystream` skill and the `snap.sh` / `sky.sh` scripts are removed.

## 0.3.4

### Patch Changes

- 83e95c9: The group missed-name check now wakes the assistant less often by mistake, and a string of misfires can't feed itself.

  - **Messages that open with another member's first name.** Jev is told when a message starts with another member's first name. It gets only that fact, never the name. Senders reach Jev as letters, so it had no way to know "Sam, who's playing Sunday?" was said to Sam.
  - **Right after he has spoken, both scores must be high enough.** "Wants a reply" must reach 0.7 (it was 0.6), and "said to him" must now also reach 0.5. Over 840 labels, wrong wakes fell from 29 to 8, and real messages caught went from 87 to 82 of 100.
  - **A budget per run of un-named wakes.** Each wake right after he has spoken costs 1 minus how often a message with that score was really for him. The rate comes from a measured table: Jev's scores are not calibrated on this question, and a 0.75 was right about half the time. A run stops once it reaches `streak_budget`, 0.6 expected wrong wakes. A confident back-and-forth barely spends it. The budget resets when someone says his name or swipe-replies to him. The streak is read back from chat.db and the decision log, so a restart loses nothing.
  - **He sees the run.** His note says how many times in a row he has been woken without his name.
  - **Calibration.** `scripts/addressing-calibrate.ts` writes the measured table for the current question wording.

  New config keys: `addressed_floor` and `streak_budget`. The approach is in `docs/group-addressing.md`.

## 0.3.3

### Patch Changes

- 76c7713: After a restart, live messages are answered while the boot catch-up is still running. Before, the watcher started only after every catch-up turn had finished. On 2026-09-24 two long turns in one DM kept every other chat unanswered for 87 minutes.

  Catch-up now:

  - reads the backlog and writes a durable ack for each row;
  - hands the watcher its cursor at once, and runs the turns in the background;
  - merges each chat's orphans and backlog into one turn;
  - adds a live message to its chat's catch-up turn if that turn hasn't started, so the chat is answered once, oldest first.

  The recovery loops still start only once catch-up has drained.

- 76c7713: Scheduled fires for one chat no longer hold up other chats. Before, the scheduler waited for each fire, a whole model turn, before starting the next. On 2026-09-25 a 38-minute background-job turn in one DM delayed the mirror's severe-weather check by 34 minutes, so it was skipped as stale. Each session's fires still run one at a time, in order.
- 96fa970: Experimental `[group_addressing]`, off by default. It lets a group message through when it's meant for the assistant but doesn't say his name. Code picks the candidates: a swipe-reply to one of his messages, a word within two letters of one of his names, or a message soon after he spoke. Jev (`typesafe/jev-1.13` on OpenRouter) decides whether each one is for him. A message it lets through reaches his turn marked as un-named, and he still decides whether to answer. `"shadow"` mode only records decisions, to `data/addressing.jsonl`.

  On the hand labels, a 0.6 threshold caught 37 of 49 missed messages and woke him wrongly for 17 of 708 other messages. `scripts/addressing-calibrate.ts` reruns that measurement after the wording or model changes.

  Swipe replies now carry their parent. iMessage stores the parent in `thread_originator_guid`, which the watcher never read, so every inline reply arrived with no parent: 91 of 91 in 90 days.

- 76c7713: The `remember_about_subject` `outcome` field now says it takes one word: worked, rejected, mixed or untested. The story goes in `learned`. The `remember_about_person` `section` field now lists its five sections and says preferences go in `what-ive-learned`. Edmund had been writing a sentence as the outcome (8 times since 2026-09-19) and naming a "preferences" section that doesn't exist.
- 76c7713: The recall index's keyword (FTS) table is repaired only by the daemon, and the repair runs as one transaction. Before, every process that opened the store, including each MCP server and each generated image, rebuilt the table whenever the counts disagreed. Those rebuilds ran without a lock timeout and outside a transaction, and they interleaved with the daemon's writes. On 2026-09-24 the rowid map held 933 entries for 104,658 rows, so updates added duplicate entries and each `semantic_search` took 5–34 s.

  What changed:

  - The store opens through `openDb`, which sets `busy_timeout`.
  - The boot check also catches a same-sized map that points at the wrong documents.
  - The indexer skips `pending.json`, which the kitchen drain rewrites every pass, so it no longer re-embeds three files a minute.

- 76c7713: A turn is no longer ended by a result that belongs to a turn the CLI started itself. When a session is resumed after its last process was killed with a background shell running, the CLI first delivers a "stopped" notification as its own turn and prints a result with `num_turns` 0. That happens before it reads our message. On 2026-09-25 that result ended a turn after 1 second. The model kept working untracked, and the memory governor evicted the "idle" worker in the middle of a render.

  Workers now:

  - pass `--replay-user-messages`;
  - stamp each message with a uuid;
  - skip a result with `num_turns` 0 that arrives before that message's echo.

  This applies to both the resident worker and the per-turn process.

- 96fa970: The spend ledger now books each turn's actual cost. The Claude CLI's `total_cost_usd` is the running total for the whole model session, carried across process restarts. Turns, cron fires and proactive fires resume a conversation, and they were booking that total as each turn's cost. One DM logged $99.03 for a turn that cost $0.11, and the ledger summed to 4-11x the real spend.

  Those callers now pass the total as `sessionTotalUsd`, along with the model session id, and the ledger books the rise since that session's last total. When that can't be known, the cost is recorded as unknown (null):

  - the total dropped, because a killed process restored an older total;
  - or a resumed session has no earlier total in the ledger.

  The log field is now `session_total` instead of `cost`. `scripts/spend-ledger-repair.ts` repairs rows booked before the fix; it dry-runs by default, and `--apply` backs up `spend.db` first.

## 0.3.2

### Patch Changes

- 078c0e4: Run the SOUL.md size gate, and send know-how to subject notes instead of SOUL.md.

  The gate for SOUL.md was written on 2026-08-28 and never called by the daemon, so the file grew from 31 KB back to 43 KB of every system prompt. It now runs in the boot sweep and after every self-note. `remember_about_self` requires a section and is limited to character and facts about Edmund's life; recipes, tool quirks and mistakes go to `remember_about_subject`, which is now in the tool catalog. The output contract states once that everything in the final text ships and that `KEEP_QUIET` is the only way to send nothing.

- e2d7027: A standing dinner text asks for a written recipe page on the day's first send again. The check read "any stored receipt" as a retry, and stored receipts still hold the last day it fired, so the page was requested once (2026-08-17) while the text promised it on 17 more days.
- b07d6ed: Scheduled and proactive wake-ups that start without the session's model conversation now carry the recent thread, as inbound cold starts do. The runner's persona-edit log says what happens (the session resumes and picks up the new prompt when its worker next starts) instead of announcing a fresh start that never happened.

## 0.3.1

### Patch Changes

- 229a464: Fixes from a review of the computer-use server. A contact's screenshot now blacks out the whole Notes window when another household's note is open and its body cannot be located, instead of covering nothing. Turning computer use off, taking an app off a list or switching the check from shadow to enforce now reaches sessions that are already running: the policy and the check's mode are read again from config.toml before every action (parsed only when the file changes), grants and grant flags the policy no longer allows are taken back, and a config that cannot be read refuses the action instead of falling back to the startup list. Before this, list_granted could show no approved apps next to two live grants that still clicked. The fixed refusals now cover their other paths: any key that would enter text in a password field is refused, not only Paste, and clicking Quit Messages, the Apple menu's Log Out, Restart, Shut Down, Sleep, Lock Screen or Force Quit, Finder's Empty Trash, or the Dock's Quit is refused like the shortcut for it. Where the element under a click in Messages or the Dock cannot be read, the click is refused. The screen lock takes, refreshes, releases and clears its file under a kernel lock, so two servers that both find a dead holder's lock can no longer both end up holding the screen, and the daemon no longer deletes a lock another server took after the daemon last read it. Delete descriptions count characters rather than UTF-16 units, so twelve forward-deletes over an emoji line no longer leave out the last line break. In Notes, after Select All (or with a selection that spans the whole note), pasting, typing, deleting or cutting is refused until a click or an arrow key moves the caret, so a whole note can no longer be replaced by paste. A scheduled note-sync turn keeps its scheduler context when a household member texts during it: the daemon now records which cron job started each turn, and the check reads that record instead of comparing the job's fire time with the latest message. The turn that message starts next still gets no scheduler context.
- 5a38db9: The computer-use safety check reuses a verdict when a check's state is exactly the same as an earlier one's within 30 minutes, instead of asking again. In one 68-minute Silhouette turn, 757 of 1,355 checks repeated an earlier one exactly (3.5 of 6.8 minutes of checking), and none got a different verdict. Errors are never reused, and any change to the action, the explanation or what the person said asks again. Delete, forward-delete and Cut with focus in a never-saved document Edmund created during the session no longer refuse on the destructive answer alone; every other harm still refuses. The harness decides whose document it is: an untitled window in an app the session launched, or one its app did not have when the session could first act there. Rewording the classifier's question was tried and rejected, because it lowered the destructive score of every Silhouette Delete, including one in a saved file (0.49 to 0.28).
- 530807d: The kitchen's "Assumed to be low/out:" section now follows the same rules as the rest of the shopping list. It used to be built before any of the household's answers were read, so "I do not buy this" and "not this trip" did nothing to an assumed line, and one-off purchases landed on it. Saying "we still have it" about a low item left it low and moved it to the confirmed "running low" section, and the site's "I already have this" reported that the ledger already agreed. Ticking an assumed line on the site and pressing Finished shopping recorded a purchase: it counted as a shopping trip, used up "not this trip" skips on other items, and could turn a one-off into a staple. A tick there now means what the list says, that they still have it: the item goes back in the kitchen with no purchase and no trip, through the same path as "I already have this" and the chat verdict. Whether a run-out was assumed is now read from the write that decided the item's state, so a rename or a price backfill cannot turn a guess into a fact. The avoid list is applied where dishes are suggested or ranked (the home page, dinner texts, the tray's buying ideas, explore, photos) and no longer where a dish is only looked up, so recipes written for the house are filtered too, and confirming a cooked avoided dish records its leftovers again. Saving a written recipe that uses an avoided food warns instead of refusing, since somebody asked for it. Avoid terms forgive singular and plural ("mushroom" catches cremini mushrooms, "mushrooms" catches mushroom) without catching an attribute ("olives" never catches olive oil). Ideas seasoned with salt and pepper are cookable instead of short two, and are no longer deleted by the next morning's prune; a basic the household does track is judged by its tracked level. An undone "we made it" or "we didn't make it" no longer counts in an item's history, and the leftover sweep's undo button, its put-back tap and its two-week exemption now ignore a put-back that was itself undone.
- 7a1fedf: Kitchen sites now live at one permanent address. A new launchd service, the kitchen host (`scripts/launchd/service.sh kitchen-host install`), keeps a share server running for each household on a fixed port, routes each request to its household by the `?key=` the page already sends, and runs a named Cloudflare tunnel to it. It checks every site through its public address each minute. Quick-tunnel links died with every reboot and every few days besides, and nothing noticed: the daily pass printed "could not reach" and then "health: nothing broken", and the health check called a dead site `ok` because a URL was recorded. `kitchen_site` now publishes the page and returns the link only once the page has answered through it. A site counts as working in the health check and the onboarding checklist only on a recent check through the host, and an unreachable one counts as broken in the daily pass. Onboarding fills in a member's missing name from the contact book and treats the people step as done only when everybody who eats there has a name. `service.sh` gains a sidecar installer that renders launchd templates; the SMS tunnel's plist had been symlinked to its template, so launchd exited 78 on every start.
- 3bdad15: The computer-use Messages scope now closes four gaps a review found. Keys and typing are judged by the window that holds the keyboard focus, and are refused when Messages cannot say which window that is. Before, they were judged by the window with the sidebar, so with another conversation open in a window of its own, a key could be sent there while the safety check was told it was the requester's. Notes works the same way now, and a window title the helper clips at 80 characters still finds its window. A title another conversation in chat.db could also have no longer identifies either one: two unnamed groups with an Alex and a Sam are both "Alex & Sam". A sidebar row counts as the requester's only when that is the one way to read it, so a DM contact named "Sam" no longer matches the group row "Sam, Alex & Jordan, see you at 6". When chat.db cannot be read, no conversation is identified and Messages stays closed. In the Messages search field, only editing the search skips the conversation check. Any other chord, cmd+delete included, goes through the check. Return, Enter and the up and down arrows open a result nobody can check first, so they are refused there. A contact's screenshot now reads the sidebar again after the capture, and retakes the image, up to three times, if a row moved into a slot left clear. After that every list is blacked out whole, and if even that does not hold, Messages and Notes are left out of the image.
- 1a3a2fd: The kitchen now records which lines of a household's Apple Note Edmund wrote, and only those can be deleted. Before, a line counted as his by where it sat: a scheduled note sync was told to delete anything above the sentinel that was not on the list, and the screen check was told to allow it, so an item somebody typed between two list lines was deleted and never reached the list, and a reworded line was overwritten. Now `kitchen_shopping noteWritten:true` takes the `noteVersion` printed with the lines Edmund worked from, records those lines, and later wakes name only his own lines that have left the list. Any other line is treated as the household's and goes onto the list. The screen check allows a scheduled deletion only for lines listed under that heading. A household with no record yet starts from the old sync's `notes.json`, and with no record at all nothing above the sentinel is deleted.

  A confirmation now records the version Edmund was shown, so a list that changed while he was editing stays behind and is woken for again, where before the change was marked as written. The watch pass does not spend a note wake while the Mac is locked: it waits and wakes once it can. A tap on the site's Apple Notes button now gets a new wake even after the list's three attempts ran out, and it makes the note due once, so later list changes wait the usual two minutes. `canEditNotes` uses the screen server's own app matching, so an entry like "Notes.app" counts.

- 3081db1: Fix a scheduled note sync that could not remove a stale line. Key presses in Notes and Messages now go to the window that holds the focused element. With several checklist lines selected, Notes puts a small untitled window in front of the note, and every key was refused with "did not say which note is open". A Delete or forward-delete is now described to the safety check by the text it removes, read from the accessibility tree, and typing over a selection by what it replaces. The destructive question now says that deleting a line a scheduled event's list no longer has is the requested edit. The scheduled event is passed to the check whole (up to 4,000 characters instead of 800). Replayed against the refused forward-delete, the check allows it: destructive 0.29 to 0.38, down from 0.74.
- 82c3fdc: A household's note title is pinned the first time Edmund confirms the note (`kitchen_shopping noteWritten:true`). Before, a household with no `note_list` derived its title from the people's names every time, so naming somebody later pointed the kitchen and the screen scope at a note that did not exist. The note sync then refused to open the real one, and could never succeed. `service.sh` now removes an installed LaunchAgent before rendering its template. If the agent was a symlink to the template, rendering wrote through the link and emptied the tracked file.
- c67d7d9: The screen's safety check no longer hears a reminder the model scheduled as Edmund's own scheduler. Since the turn-trigger context was added, any cron job that started a turn reached the check as "Edmund's own scheduler started this turn", with carrying it out counted as requested, deletes above a note's sentinel allowed, and the on-screen-instructions question waived. `schedule_reminder` and `update_reminder` store the model's text word for word, and data-trigger fires carry the model's brief and fetched data, so a model could write itself that permission a minute ahead. Cron jobs now record whether harness code wrote their text (`harness_written`, default 0, older rows 0). Only kitchen wakes and their retries set it, and rewriting a job's text clears it. The check gets the scheduler framing only for those jobs.
- 9e20d6b: A computer-use `wait` right after an action in a batch now ends once the screen has shown the action's effect and held still for 300 ms, instead of sleeping in full. The helper remembers the screen just before the input (the same apps a capture would show, below the menu bar, at half resolution) and compares frames exactly. A wait with no visible effect, one longer than 10 seconds, or one whose watch fails still sleeps the whole time. One 68-minute turn on 2026-09-23 spent 599 s in 560 waits, 532 of them a flat second. On the live screen, a change that appears at once returns in about 0.45 s, one that starts 800 ms late is not cut short, and a still or constantly animating screen waits the full time.

## 0.3.0

### Minor Changes

- 338ad51: Add a computer-use MCP server (`src/mcp/computer-use`) that lets Edmund see and drive native Mac apps. It has the same 24 tools and parameters as Claude Code's built-in computer-use server, which only runs in interactive sessions, plus a required `explanation` of at least 100 characters on every tool.

  Only iMessage and SMS conversations get it, each with its own app list in the new `[computer_use]` section. The owner is recognised by handle (`[security] operator_handles`, else `[alerts] operator_handle`), never by `contact_tier`, which grants host access and would otherwise hand every contact the owner's screen. Every other DM and group gets `contact_apps`, and only while the safety check enforces. Guests, the mirror and sub-agents get nothing.

  Before any action runs, the harness checks it in its own code first and then asks Jev (`typesafe/jev-1.13`, through OpenRouter). Jev receives the action in words, who asked and from which conversation, their latest messages from chat.db, and the model's explanation. The action is refused if the check cannot run. In `shadow` mode verdicts are only recorded, without holding up the action; each verdict records its request attempts.

  Some things are always refused, without asking Jev: shortcuts that end the session, quitting Messages, and typing into password fields. Messages actions are limited to the conversation the request came from, and Notes edits to the requester's household list, which the kitchen integration supplies through `screenScope`. Contacts' screenshots show only granted apps, with every other conversation and list blacked out.

  One conversation drives the screen at a time: another waits up to two minutes, then is told the screen is busy. When a turn ends the daemon signals that conversation's server, which quits the apps its turn launched (by process, never Messages, never an app that was already running) and releases the screen. The feature is off by default.

- 2e655fd: The kitchen now reasons about what is really in the house instead of trusting fixed shelf-life clocks. Each item carries evidence (purchases, meals cooked or suggested with it, the last time anyone saw it, and how long it keeps where it is stored), a morning review hands the uncertain items to the household's main session for a verdict, and suspected run-outs wait for a short yes/no follow-up the day after a meal. Unanswered suspicions are assumed and listed under "Assumed to be low/out:". The shopping list only restocks items bought on two or more trips, Make requests from the site become a conversation in the tapper's own chat, and meal picks honour the household's avoid list and no longer build dinners around deli meat or other lunch food.
- 58d3e06: The kitchen no longer writes Apple Notes itself. The background sync that drove a signed-in Chrome on icloud.com to rewrite each household's note, and the invites it sent the same way, are gone. Edmund now keeps each household's shared note up to date on screen, in the Notes app, with the computer-use tools: changing only the lines that differ and leaving ticks alone. When a household's list changes and then holds still for two minutes, the watch pass wakes that household's session to do it, with the lines the note should have. It only wakes a chat that the computer-use policy gives Notes, and each list wakes at most three times. `kitchen_shopping` loses `notes`, `share` and `shareWith`, and gains `noteWritten`, which Edmund sets once the note matches.

### Patch Changes

- a0d643a: Fix contacts' screenshots showing other people's conversations. On macOS 26 a capture that includes only some apps covered just the box around their windows, stretched to fill the image, so the black-outs (placed at the windows' real positions) missed: a test capture as a contact showed every other conversation in the Messages sidebar. The capture now always covers the whole display. A live test (`EDMUND_LIVE_SCREEN=1`) compares a contact's capture with the owner's and fails if the window moves.
- 4fbbd43: `KEEP_QUIET` on the first or last line of a reply now vetoes the whole reply, so narration beside the sentinel is dropped instead of shipped. `edit_message` and `unsend_message` confirm the outcome against chat.db and report a request Messages accepted but never applied as an error instead of success.
- 2e71565: Kitchen meal ideas, explore suggestions, shopping decisions, shelf-photo reads, onboarding reads, and spoken cooking answers now run in the household's main session instead of direct OpenRouter text calls. Deterministic inventory work remains local, and generated card photography and speech synthesis remain presentation-only media calls.

## 0.2.0

### Minor Changes

- c8007e1: Install from one checkout. `imcore-bridge` now comes from its GitHub release
  tarball rather than a sibling directory, so `git clone && bun install` is the
  whole setup and the dylib is compiled during install.
- 5bad254: Add design documentation covering what is novel in the project, and lead the
  README with it rather than with the messaging transport. New pages: thesis,
  memory architecture, context economics, proactive economics, failure model,
  skill exchange, engineering notes.

### Patch Changes

- b1ae4c4: Pin imcore-bridge v0.2.3, which is the first release published by the bridge's
  own automated pipeline.

## 0.1.0

### Minor Changes

- 8f941cd: First public release: the documentation set, the `[security]` trust policy
  with safe defaults, dashboard and daemon hardening, revocable portal links,
  and a tree scrubbed of real identifiers.

### Patch Changes

- cc54099: Take the dependency updates that pass the gates: TypeScript 7, cloudflare 7
  (its snapshot response fields are optional now, so a partial render is
  reported rather than written out as an empty file), concurrently 10,
  changesets 3, hookform resolvers 5, and the GitHub Actions majors. Clear
  every high-severity advisory by pinning patched versions of six transitive
  packages. CI now typechecks and builds both front ends, which is where three
  type errors had been hiding, and the audit gate retries instead of failing
  the build when the advisory registry does not answer.
- 9cdf62c: Move the user portal to Vite 8 with the matching React plugin major. The
  plugin was declined last time because it would not build against Vite 6; it
  builds against Vite 8, so the two move together.
- 28adac8: Move the operator dashboard to Vite 8 with the matching React plugin, and
  take zod 4 there (it is a dependency the app's own source never imports).

Notable changes, newest first. Dates are absolute.

## Unreleased

- Scrubbed the tree of real identifiers: phone numbers, the bot's Apple ID,
  the home coordinates and address, the Pi credentials and the operator's
  name now come from `.env`, `[owner].name` or synthetic fixtures. A
  personal newsletter playbook and a scraped camera dataset left the tree.
- A `[security]` config section holding the trust decisions: model host
  access (sandboxed by default), a contact tier for allowlisted people who
  are not the operator, and explicit flags before an empty allowlist admits
  everyone. Existing deployments write their previous choices into the
  section to keep behaviour.
- Dashboard hardening: loopback bind by default, login throttling, Strict
  cookies with Secure over TLS, an origin check on mutations, body limits
  before authentication, no exception text in responses, real path checks
  on served files, security headers, longer PINs.
- Structural masking of every credential shaped config value in the
  dashboard API, and of credential shaped tool arguments in the daemon log.
- The SSRF guard now checks every redirect hop, and the data trigger probe
  goes through it.
- Trading: the risk check refuses model supplied account numbers unless a
  code level broker fetches them or the operator opts in; the trading
  dashboard escapes everything it renders.
- Portal links can be revoked per conversation, and the erase action needs a
  server checked confirmation.
- Background job lookups are scoped to the session that started them.
- Private umask and a permission sweep of data, persona, sandbox and config
  at boot.

- Prepared the repository for public release: rewrote the README and the
  documentation set, added CONTRIBUTING and SECURITY, moved deployment
  specific documents and campaign briefs out of the tracked tree, and replaced
  real identifiers in the example config and tests with placeholders.

## 2026-09-02

- Per person generation credits: each DM gets a provisioned OpenRouter key
  whose limit tracks Stripe payments. No local ledger.
- The per person portal rebuilt as a React application.
- An SMS channel over Twilio on the shared pipeline, off by default.

## 2026-08-28

- Root cause and fix for sends misrouting on macOS 26: dispatch through the
  chat registry rather than the adjusting send method.
- Operating principles layer: a consolidation pass that turns observations
  into rules.
- Domain notes, archiving of the global self file with recall indexing,
  tapback attribution in history, Apple Maps cards for addresses.

## Earlier

The design records in `docs/design/` describe each subsystem as it was
planned, and the git history describes it as it was built.

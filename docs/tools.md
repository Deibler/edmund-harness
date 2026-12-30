# Tools the model can call

Every turn runs with an MCP server (`src/mcp/server.ts`) that registers the
tools below. The set depends on who is talking. The operator gets all of it.
An allowlisted contact, under the default `[security].contact_tier`, loses the
tools that reach other people or the global memory: the contact list, relays
and errands, `remember_about_self`, `update_self_memory`,
`remember_about_subject`, `memory_search`, and skill publishing or
installing; `semantic_search` also refuses the cross chat scopes. Guests get a
conversational subset with no memory, history, filesystem, scheduling or
integrations. Sub-agents lose the tools that would let them spawn more agents. Integrations add their own tools by
manifest and never for guests.

There are 91 core tools. This page groups them; the source files under
`src/mcp/tools/` are the reference for arguments.

## Messaging in the current chat

| Tool | What it does |
|---|---|
| `send_message` | Send a bubble now, mid turn, instead of waiting for the final reply |
| `send_attachment` | Send a file; images are resized and videos transcoded first |
| `send_location` | Send an Apple Maps card for an address or coordinates |
| `react` | Add a tapback to a message |
| `check_incoming` | Peek at messages that arrived while this turn was running |
| `shelve` | Put a finished file on the person's shelf: a permanent link plus their shelf page, newest first |
| `activate_typing` | Show the typing indicator |
| `send_chat_link` | Text the person a sign-in link to [the website](website.md). The model never sees it |
| `website_sign_ins` | List the browsers signed in there, or sign them out |
| `job_links` | The link of a job they ask to follow, or no more of them. Only where the website is |

## iMessage actions

`edit_message`, `unsend_message`, `delete_message`, `rename_group`,
`set_group_photo`, `add_group_member`, `remove_group_member`, `leave_group`,
`create_chat`. Group operations only register inside a group.

`edit_message` and `unsend_message` confirm the outcome against chat.db before
reporting success. Messages accepts both requests one way, and a request that
imagent drops still returns cleanly, so "accepted" is not the outcome.

## Other people and other chats

| Tool | What it does |
|---|---|
| `list_contacts` | Names and handles from Contacts plus configured aliases |
| `message_contact` | Relay a message into another person's session. Depth is capped at three so relays cannot chain forever, and media is staged into the recipient's sandbox |
| `ask_contact`, `report_errand`, `list_errands`, `cancel_errand` | A relay that expects an answer back, tracked in `errands.db` |

## History and recall

| Tool | What it does |
|---|---|
| `search_history`, `get_message`, `get_thread_context` | Query `chat.db` for this conversation |
| `catch_me_up` | Summarise what happened in a thread; the recap is stored for recall |
| `list_attachments` | Attachments in this conversation |
| `semantic_search`, `memory_search` | Query the recall index |
| `topics` | What this conversation has been about, and one topic read back in full. If `[topics].enabled` |

## Memory

`remember_about_person`, `read_person_file`, `write_person_file`,
`remember_about_subject`, `remember_about_self`, `read_self_memory`,
`update_self_memory`. See [memory.md](memory.md).

`read_section_details` opens the longer file behind a section of the prompt. A
conversation has it only when it is in the audience of a section that has one
(`[[prompt_sections]]`, [configuration.md](configuration.md)).

## Generation and media

| Tool | What it does |
|---|---|
| `generate_image`, `generate_video`, `generate_audio` | Generate through OpenRouter and deliver the result to the chat |
| `list_image_models`, `list_video_models`, `list_audio_models` | What is available |
| `model_scorecard`, `rate_model_output` | Track which models produce good results |
| `transcribe_audio` | Speech to text for a voice memo (local whisper.cpp first) |
| `analyze_video` | Watch a video: frames on contact sheets the model sees, plus a transcript |
| `blind_check` | A cold description of a render from a model not told what it should be, with counts of every repeated part |

Every generation goes through the credits layer. If the person's wallet
cannot cover it, the tool refuses with a message the model relays along with a
link to top up. See [generation-credits.md](generation-credits.md).

## Web

`web_search` searches the web, the news, images or videos (`kind`), over all
time or the last day, week, month or year (`since`), with the engine the model
picks (`engine`):

| Engine | How it is asked | Good for |
|---|---|---|
| `brave` | Its API, with `[keys].brave`. Under a second | Dates and text from the page. The only one for news, images, videos and page text |
| `openai` | One search by a small model through Codex, on its sign-in. About 4 s | Current news, local pages, `site:` |
| `claude` | One search by a small model through Claude Code, on its sign-in. About 6 s | Many links at once, with a summary of them |
| `duckduckgo` | Its results page, in this Mac's own hidden browser. About 3 s | The usual ten results with nobody's plan or key; `since`, `site:` |

Only the engines set up here are offered (`[web_search]`, `[keys].brave`). On
29 searches people had made, graded blind on 2026-12-30, Brave got 8.4 of 10
and OpenAI 8.1; Claude got 8.5 on the 12 it was tried on in the mode used
here. On 16 others DuckDuckGo got 8.8 and OpenAI 8.6. They miss different things, so the model is told to ask another when one
comes back thin.

With none picked, a conversation asks Brave first, because someone is waiting,
and a helper asks it last, because helpers search by the dozen. Brave goes last
for both once 15% of its month is left, which is kept for what only it can
search, and on a plan that bills each search. An engine that gives no answer is
followed by the next, and the result says which one answered and what it could
not do. The order is in `src/model/web-search.ts`; each search leaves a
`web_search answered` line in the `tool` log with the engine and whether it was
picked.

For the two run by a CLI, what is read is the list the engine handed the model,
not what the model wrote about it. The call has no tool but the search.

DuckDuckGo's page for browsers without JavaScript lets robots in by its
robots.txt; Google's and Bing's results pages do not, so they are not offered.
It still asked for proof of a person on 1 of those 16 searches, made two at a
time. Nothing here answers such a challenge: the next engine is asked.

`kind: "pages"` brings back the text of the best pages instead of links, out of
Brave's index: no site is visited, so none can refuse. It is paid by the call
from the account's credit; when the credit is spent, it gives links. Searches
from one conversation are spaced at the rate Brave states with each answer, and
one refused for the second is waited out. A spent allowance is different: the
other engines answer, and the operator is texted
(`src/alerts/search-allowance.ts`).

One tool searches and one reads: `web_search`, and `web_fetch` (with an SSRF
guard that refuses private addresses on every hop). `check_bg_job`
looks at one long running fetch, and `read_job` with no job lists them.

`web_fetch` reads HTML, plain text, JSON and PDFs (through `pdftotext`).
There are three ways to a page (`src/web/read-page.ts`), each a different
thing:

1. **Ask the site.** The request says it is a page reader. Until 2026-12-25 it
   claimed to be Chrome 122, and that was what many walls turned away: of 130
   pages that had refused it, the old name opened 8 and the honest one 41.
2. **Open it in a browser on this Mac**, for a page that needs one:
   WebKit with nothing on screen (`src/web/native/page-reader.swift`, compiled
   on first use), an in-memory data store so no login of Safari's is sent and
   nothing is kept, no sound, and every load to this machine or the local
   network refused.
3. **A stored copy**: the newest in the Wayback Machine, with its date at the
   top because a price or a schedule may have changed since; or, where there
   is none, the text Brave's index holds for that exact address, marked as
   possibly partial and undated. The second is one paid call. Of 18 pages that
   nothing else had opened, it held 10 (2026-12-25).

What each site needs is remembered for two weeks (`src/web/site-routes.ts`),
so a read starts with the way that works instead of being refused first. Over
2026-12-06 to 25, 63% of reads were of a site read before, and 92% of those
went the way the last one had.

An address that carries what looks like a credential is never handed to
either store. No way in solves a challenge: when none gives the page, the
result says plainly that it was not read, and what each attempt met. A page
that is gone (404, 410) is reported gone.

Safari itself is not driven, on purpose: it carries whatever it is signed in
to, and the on-screen tools need the screen, which belongs to whoever is at
the Mac.

Each page read another way leaves a `web_fetch read another way` line in the
`tool` log with the reader's name; count those against `✗ web_fetch` to see
what each way is worth.

## The 3D printer (integrations/printer)

`printer_status`, `printer_camera`, `printer_watch`, `printer_timelapse`,
`printer_error_lookup`: read everything about a Bambu Lab printer, see it, and
be woken at a percent, a layer, the end (with a photo), a pause, an error, or
a filament change. `print_slice`, `print_preview`, `print_settings`: slice with
Bambu Studio's own engine and any setting, with every slicer warning, and look
at the toolpaths from any side, by layer, with seams, supports and overhangs.
`print_worklog`: the work log every conversation shares (what each is printing,
for whom, in which colors, what each loaded spool is for, each AMS change); a
print is filed in it before any work on it starts.
`print_job`, `print_request_approval`, `print_start`, `print_control`: the job,
its filament plan, the approver's yes (read from Messages), the gated start,
and approved cancel or resume. There is no pause. `print_approvers`: who the
approver lets approve their own prints, after confirming their filament. `makerworld_search`,
`makerworld_model`, `makerworld_download`, `makerworld_login`,
`makerworld_package`: find, show, download, alter and package MakerWorld
models. Details in integrations/printer/README.md and the `printing` skill.

## Scheduling and proactive behaviour

| Tool | What it does |
|---|---|
| `schedule_reminder`, `update_reminder`, `list_reminders`, `cancel_reminder` | Cron jobs that wake this session with a scheduled event |
| `poke` | Wake this session again in 10 to 300 seconds |
| `set_trigger`, `list_triggers`, `cancel_trigger` | A probe and a predicate the daemon evaluates without the model; fires only on a real change |
| `start_mission`, `list_missions`, `end_mission` | A recurring job with a brief and a notes file whose routine checks stay silent |
| `set_brown_nose`, `enable_brown_nose`, `disable_brown_nose` | Per-person proactive outreach settings |
| `set_chip_in` | Whether he joins this group's conversations uninvited; there only in groups `[chip_in]` covers |
| `add_focus_suggestion`, `clear_focus_suggestions`, `query_ghost`, `ghost_status` | Steer and inspect the proactive observer |
| `get_portal_link` | A link to the person's own portal |

See [proactive.md](proactive.md).

## Helpers

Edmund's side of a job. See [helpers.md](helpers.md).

| Tool | What it does |
|---|---|
| `start_job` | Give work to one or more helpers, or add helpers to a job. One can be a copy of the conversation, or wait for something to happen; triggers say what else happens by itself. `follow` asks for [a link to watch it by](helpers.md#following-a-job) |
| `post_to_job` | Answer or tell helpers something, or record a decision. One that had finished takes its work up again |
| `redirect_helper` | Another task in place of the one a helper has, at once |
| `mark_wrong` | Strike out something posted that turned out wrong |
| `read_job` | One job's channel and results, or everything running |
| `stop_job` | Stop a job, or one helper on it |

What a helper has in place of the tools that reach people:

| Tool | What it does |
|---|---|
| `post_update` | Tell the others something, or set the line that says what it is doing |
| `post_finding` | Something found out: what was seen, where, and what it means |
| `ask_question` | Ask Edmund, and go on with a best guess |
| `report_blocked` | Say it cannot go on, and what it needs |
| `claim_part` | Take a part of the work, unless someone has |
| `read_channel` | Look something up in the job's channel |
| `finish_work` | Hand the work in. Nothing else does |

## Skills

| Tool | What it does |
|---|---|
| `list_skills`, `read_skill` | Discover and read a skill. A public skill's body is withheld until the person has consented to its use |
| `create_skill`, `update_skill`, `publish_skill`, `unpublish_skill` | The model can write skills for itself |
| `confirm_skill_use` | Refused unless a human turn arrived after the consent question was asked |
| `search_marketplace`, `install_skill`, `uninstall_skill`, `list_installed_skills` | Skills from a registry |

See [skills.md](skills.md).

## The gates every tool passes

- **Path safety**: `assertPathSafe` refuses paths under `~/.ssh`, keychains,
  `state.db` and `config.toml`, and anything outside the session's sandbox
  or the data directory.
- **Send verification**: the same post-send check the daemon runs also runs
  inside the MCP process, and a registry heal is requested over the control
  socket rather than performed locally.
- **Stdout protection**: the console is redirected to stderr before anything
  else loads, because stdout is the JSON-RPC stream.
- **Schema hygiene**: zod errors are reformatted with the expected fields, and
  common argument aliases are normalised. A zod type the MCP SDK cannot
  publish would produce an empty schema and a model that guesses; the test
  suite pins the published schemas for that reason.

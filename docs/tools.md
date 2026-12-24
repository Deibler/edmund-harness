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

One tool searches and one reads: `web_search` (Brave) and `web_fetch` (with an
SSRF guard that refuses private addresses on every hop). `check_bg_job` and
`list_bg_jobs` are for long running fetches.

`web_fetch` reads HTML, plain text, JSON and PDFs (through `pdftotext`). When
a site turns a plain request away (a bot wall, a status that refuses clients,
a timeout, a page with almost no text on it) it asks other readers in order
and takes the first that returns the page and not a wall:

1. the rendering service, when `[cloudflare]` has credentials: about 2 s a
   page;
2. Safari's engine on this Mac (`src/web/native/page-reader.swift`, compiled
   on first use): WebKit with nothing on screen, an in-memory data store so
   no login of Safari's is sent and nothing is kept, no sound, and every
   load to this machine or the local network refused. It asks plainly, and
   under Safari's name if that meets a wall;
3. the newest stored copy in the Wayback Machine, whose date is said at the
   top of the result, because a price or a schedule may have changed since.

Where the engine cannot be built (not a Mac, no Swift compiler) headless
Chrome stands in for it: last when there is a rendering service, first when
there is not. A stored copy older
than 30 days is held back while a live reader after it is tried. An address
that carries what looks like a credential is never handed to the archive. No
reader solves a challenge: when every one is refused, the result says
plainly that the page was not read, and what each attempt met. A page that
is gone (404, 410) is reported gone and no reader is asked.

Safari itself is not driven, on purpose: it carries whatever it is signed in
to, and the on-screen tools need the screen, which belongs to whoever is at
the Mac.

Each page read another way leaves a `web_fetch read another way` line in the
`tool` log with the reader's name; count those against `✗ web_fetch` to see
what the readers are worth. Measured on the 50 pages that had walled a plain
fetch in the ten days to 2026-12-05: alone, Safari's engine opened 45, the
renderer 33, the archive 30 and headless Chrome 23; in the order above, 47 to
49 were read from run to run, in a median of about 3 s. A few sites (a big
shop's search, one local news site) let the engine in at one hour and not at
the next.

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
| `add_focus_suggestion`, `clear_focus_suggestions`, `query_ghost`, `ghost_status` | Steer and inspect the proactive observer |
| `get_portal_link` | A link to the person's own portal |

See [proactive.md](proactive.md).

## Agents and research

| Tool | What it does |
|---|---|
| `spawn_agent`, `check_agent`, `list_agents`, `read_agent_result`, `cancel_agent` | Detached sub-agents that work in the session's sandbox and report back |
| `handoff_current_work` | Hand the current task to a fresh agent |
| `spawn_team`, `list_team`, `read_team_results`, `cancel_team` | Several agents on one question |
| `deep_research` | Plan sub-queries, fan out researchers, synthesise when the last one finishes |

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

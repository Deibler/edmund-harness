# printer

Edmund's hands and eyes on a Bambu Lab printer (built and verified against a
P2S with an AMS 2 Pro, firmware 01.03). Every conversation can read the
printer, slice and preview, find models on MakerWorld, and ask for a print.
A print starts only after the approver says yes in Messages, or, for someone
the approver has allowed, after their own yes and their word on the filament.

## What it does

- **See everything**: state, progress, time left, temperatures, every AMS
  slot (material, color, RFID, remaining), humidity, errors in Bambu's own
  words (2,000+ HMS and device codes, refreshed weekly from Bambu), the
  camera, timelapses, the model files on the printer.
- **Wake-ups**: at a percent or layer, at the end (with a photo), on a pause
  or state change, on a new error, or when the AMS filament changes. Every
  print Edmund follows gets a look at its first layer (with a photo),
  progress, errors and pauses for the conversation it belongs to, and one
  report of its end, however it ends.
- **People use the printer too, and say nothing about it.** A print stopped
  at the printer is recorded as that, with how far it had got, and not as a
  failure. One a person starts again at the printer is picked up, with its
  wake-ups, and its conversation is told. A print nobody asked Edmund for is
  written down and shown in the work log, and wakes nobody. Spool changes
  are recorded as they happen, a spool taken out and put back unchanged
  included.
- **Slice with Bambu Studio's engine**, headless, with any setting, for one
  model, a multi-part multi-color assembly, or a MakerWorld project; scale,
  rotate, recolor, pick a plate. The layer height and the finish are chosen
  separately: fast (Bambu's Standard presets), display (its High Quality
  presets at the same layer height) or detail (display with Arachne walls
  and slowed small loops). The finish has no default, because with one, 82
  of the first 91 jobs went out at the fastest preset whatever they were. A
  slice can also be made for a nozzle that is not fitted, to see what a swap
  would cost before asking a person for it. Every slicer warning and error (overhangs
  that need support, floating parts, collisions) comes back in the app's
  words, and every requested setting is checked against the G-code's own
  config block, so nothing is silently ignored.
- **Check the model itself on every slice** (`src/designcheck.ts`): the
  shared CAD environment's `cad-check` measures the sliced file as it will
  print (closed, standing on the plate, walls, overhangs, bridges, fine
  detail, colors that overlap, color changes by layer) and marks what it
  flags in a picture. The slicer reports none of these; a coupon with
  strokes down to 0.18 mm slices with "warnings: none". It never blocks a
  slice: when it is not installed, silent or slow, the slice says the model
  was not measured.
- **Preview** the toolpaths from any side, by feature or filament, one layer
  at a time, with seams in red, supports or overhangs picked out, plus an
  analysis (layers, seams aligned or scattered, supports, bridges, filament
  changes, time by feature). A small software renderer draws them, so it
  works with the screen locked.
- **One work log for every conversation**: before any work on a print starts
  its conversation files what it is, who it is for and the colors it will
  use. Every conversation reads the whole log: each piece of work and where
  it stands, the filament it needs and whether that is loaded, what each
  loaded spool is for, and each change in the AMS with its time. A
  conversation writes those three things once; the rest is derived (where an
  entry stands from its jobs, a sliced print's colors from its file, what is
  loaded from the printer), and an entry nobody works on lapses after two
  days, so nothing has to be kept up for it to stay true.
- **Jobs and approval**: a sliced file becomes a job; the requester's design
  OK is recorded; the filament plan says which slot each color comes from
  and exactly what to load or swap; the ask goes to the approver (in the
  group if they are in it, on either line, else their DM in Messages); their
  reply is read from that chat's own record: chat.db, or the SMS store for a
  group text. A print made in one conversation can be asked for from another
  the approver is in, which brings the print there (`src/ask.ts`).
- **A live page per print** at `<shelf origin>/print/<token>/`: live video
  (the camera's own H.264 passed through as HLS, 30 fps, with the system's
  full-screen player on an iPhone), an interactive 3D view of the model on its
  plate in its filament colors with what is still to print shown faintly,
  progress, time left, temperatures, filament, and at the end the photo and
  the timelapse.
- **MakerWorld**: search, read a model's profiles and license, fetch photos
  to send, download a project to print or alter, and package a print for
  publishing.

## Setup

1. `config.toml`:

   ```toml
   [printer]
   enabled = true
   host = "<printer IP>"
   access_code = "<8 characters from the printer's network screen>"
   serial = "<printer serial>"
   name = "the P2S"
   plate = "textured_pei"
   ```

   The serial is also the CN of the printer's TLS certificate, which every
   connection pins. Approvers default to `[security] operator_handles`.
2. `brew install --cask bambu-studio` (slicing) and `brew install ffmpeg`
   (camera).
3. On the printer's screen, network settings: **LAN Only Liveview** on, for
   the camera and the live page's video. It does not need LAN Only Mode;
   Bambu Handy keeps its camera.
4. For Edmund to start prints, one of:
   - **Bambu Connect** (`send_via = "auto"` or `"bambu_connect"`):
     `brew install --cask bambu-connect`, open it once and sign in to the
     Bambu account the printer is bound to. The printer stays in cloud mode,
     so Bambu Handy, its notifications and cloud printing keep working. The
     process that launches the daemon needs Accessibility permission (it
     already does if `[computer_use]` works).
   - **Developer Mode** (`send_via = "lan"`, or `"auto"` when it is on): LAN
     Only Mode, then Developer Mode, on the printer. This turns Bambu Handy
     and cloud printing off. Cancel and resume currently need this route.

   Bambu's firmware rejects unsigned print commands from anything else.
   Without either, Edmund still reads, slices, previews, plans and asks; the
   approver starts the print from the printer or Bambu Studio.
5. MakerWorld downloads: in the approver's DM, Edmund runs `makerworld_login`
   (Bambu emails a one-time code; no password is stored). The token is kept
   owner-readable in `data/printer/bambu-cloud.json` and lasts about a year.
6. `edmund restart` starts the runtime and restarts the kitchen host, which
   publishes `/print/` pages through its named tunnel.

## Safety model

- **One path moves the printer.** Only the daemon's runtime
  (`src/runtime.ts`) sends a print, cancel or resume. Session tools ask it
  over a loopback API with a per-boot secret, and it re-checks everything
  itself. A structural test fails if any other file sends a print command.
- **The start gate** (`src/gate.ts`, every condition break-tested):
  the conversation calling is the one that asked; an ask exists for this job;
  an approver's plain yes (or like on the ask) appears in chat.db after the
  ask and within `approval_ttl_hours`; the printer is idle, fresh, reachable
  by a route that can start it (Developer Mode, or Bambu Connect), with no
  serious errors; every filament is loaded where the approved plan put it (a
  re-slice or a new color voids the yes); Edmund took a camera frame after
  the yes; and either an independent model, told nothing about the job,
  looked at a fresh frame and said the plate is CLEAR, or (when it was
  unsure) an approver answered yes to Edmund's photo of the plate, asked
  after the print's yes, within the last 15 minutes.
- **Bambu Connect** is driven through macOS Accessibility
  (`native/connect.swift`, `src/connect.ts`): controls are found by role and
  label, never by screen position, and only an allowlist inside the app's
  window is ever pressed (never the system menu, logging the printer out, or
  pause). Before Send, the send dialog is read and must show this printer
  (its account name, looked up by serial), each filament from the slot the
  plan chose (or a slot holding the same material and color), and the
  configured timelapse; anything else cancels the dialog. Whether the print
  then started is read from the printer, not from Bambu Connect.
- **Cancel and resume** each need their own fresh yes. **Pause does not
  exist**: no tool offers it, the API refuses it, and the MQTT link throws on
  it.
- A yes is spent once (a failed start gives it back), and two starts of the
  same job cannot both win.
- **Approving your own prints.** The approver can let a person approve the
  prints they ask for in their own DM (`print_approvers`, in the approver's
  DM: the tool sends the approver the question and only their yes in chat.db
  turns it on; revoking is immediate). For such a job that person's yes
  counts as the approver's does, and the gate then also wants their yes,
  under 30 minutes old, to a question naming each spool and its slot: the
  AMS reports what it was told, and a spool set by hand is whatever the
  person who set it said. That confirmation is void the moment the plan or
  any tray it uses changes. They may also confirm the plate from a photo for
  their own print. Never in a group, where the tools cannot tell members
  apart, and never for a cancel or a resume.
- **Filed first.** A job that is not in the work log does not start, and the
  tools refuse to slice for print or to create a job before the entry exists.
- **An end nobody saw.** A print's end is seen as a step between two status
  reports, and a restart across that step used to leave the job "printing"
  for ever, to be mistaken for the next print that ended. Every few seconds
  a job marked printing that the printer is no longer running is closed from
  what the printer says now, or as "ended" when it has moved on, and its
  conversation is told, unless it is found days late.
- **How a print ended** (`src/ends.ts`). The printer says FAILED for a stop
  by a person and for its own fault alike, and names the cause afterwards
  (measured: "The task was canceled" 3 to 28 seconds later; the eleven
  prints first recorded as failed were all stops). So a stop is recorded at
  once and named when the cause arrives, within a minute: stopped at the
  printer by a person, Edmund's own approved cancel, a fault in Bambu's
  words, or no reason given. The conversation gets one message, after that.
  The three wake-ups a start used to set all fired on a stop, one of them
  saying the print was done. An end that was seen and not yet told when the
  daemon stopped is told by the next one.
- **Whose print is it** (`identifyPrint`). A print that begins is Edmund's
  own (he marks the job before he sends it), or a job that ended short
  within two days and that a person started again at the printer under the
  same name (picked up, attempt counted, no approval asked of anyone), or a
  person's own (logged after 30 seconds, never attributed to a job). A
  finished job printed again from the printer's history is a person's own
  print, not a retry.
- **A nozzle is changed by hand too.** A sliced file says which nozzle it is
  for; a job sliced for another nozzle than the one fitted does not start.
- **Settings that mislead are caught before the slice** (`src/setting-rules.ts`).
  `flush_into_objects` for a whole print turns a two colour part into one
  colour with no warning, so it is refused. A scarf seam asked for without
  its companion key is written into the file and changes nothing, so the key
  is added. And when a design assigns a filament that the slice prints
  nothing with, the result says so.
- **Photos seconds apart share the light** (`snapshot`). Edmund's look at the
  plate and the independent check follow each other within seconds. Each
  used to switch the chamber light on and off around its own frame, reading
  the light's state from a report that trails a command, so the second photo
  was taken in the dark whenever there was no daylight (measured on two
  frames 3 s apart: brightness 116, then 21). That is why 32 of 80 plate
  checks were unsure. A light switched on for a photo is now held for the
  next one and switched off once.
- **A filament confirmation does not outlive a spool change.** Any change in
  the AMS after someone confirmed their filament voids it, the same
  settings re-loaded included: a spool set by hand is whatever was put in.

## How it fits together

```
session tools (tools.ts) ── loopback API + secret ──> daemon runtime (src/runtime.ts)
   read-only fallback: direct MQTT / port 6000             │ one MQTT link (8883, TLS, CN pinned)
                                                           │ camera host (its own process): the one RTSPS 322 connection,
                                                           │   HLS for /printcam/<token>/ and stills for everything else
                                                           │ file service (port 6000: uploads, timelapses)
                                                           │ chat.db (approvals), printer.db (jobs, watches)
                                                           │ Bambu Connect (Accessibility helper) for starts in cloud mode
                                                           └ /print/<token>/ page, mounted on the kitchen host
```

Protocol notes, verified on this printer 2026-10-25: status and `system`
commands (the chamber light) work in any mode; the P2S serves its file list,
downloads and uploads on TLS port 6000 (not FTPS, which follows a USB stick);
the camera is RTSPS on 322, not the P1's JPEG stream; `print.fun` bit 29 set
means Developer Mode is off. Starting a print over the LAN uploads the
`.gcode.3mf` into the model cache over port 6000 and sends `project_file`
with `brtc://emmc/<name>`, the same as Bambu Studio's LAN print. LAN Only
Liveview turns the RTSPS stream on in cloud mode (`ipcam.rtsp_url` stops
reading "disable"). Bambu Connect 2.5 exits when started with a debugging
port; its accessibility tree carries every label and the DOM classes
(`semi-radio-checked` marks the chosen option).

## Data

- `data/printer/printer.db`: jobs, approvals, watches, events (among them
  each AMS change), the work log, and who approves their own prints.
- `data/printer/jobs/<id>/`: plate render, first-layer photo, final photo
  or the photo taken when it stopped, timelapse.
- `data/printer/frames/`: camera frames (kept a day).
- `data/printer/live/`: the stream's HLS segments, while someone watches.
- `data/printer/live-tokens.json`: the pages the camera host may stream to.
- `data/printer/jobs/<id>/viewer.json`, `viewer.bin`: the page's 3D view, built
  by `scripts/viewer-model.ts` in its own process.
- `data/printer/hms-en.json`: Bambu's error text, refreshed weekly
  (falls back to `assets/hms-en.json` here).
- `data/printer/runtime.json`: the runtime's loopback port and secret.
- `data/state/web-mounts.json`: `/print/` -> the runtime's port, for the kitchen host.

## Tests

`bun test ./integrations/printer/test`: protocol framing, state parsing,
error decoding, color and filament planning, approvals against a temporary
chat.db, every start-gate condition (self-approval and its filament check
included), the work log and what is derived for it, how a print ends and
what a person at the printer does to it (played to the runtime as the
reports a printer sends), the chamber light across photos, the finishes
(sliced for real where Bambu Studio is installed), every setting key the
skill teaches against the table of keys the slicer accepts, watches, G-code analysis and rendering,
slicer log and config parsing, the page, the store's races, structural
guards, and the runtime's HTTP surface.

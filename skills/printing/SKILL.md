---
name: printing
description: Run the household's Bambu Lab P2S 3D printer like an expert. Designing for print, finding models on MakerWorld, slicing with the right settings, reading the preview and every slicer warning, filament and AMS planning, the approval rule, watching prints, reading Bambu errors, timelapses, and publishing to MakerWorld. Read before any print-related reply.
when: anything for the 3D printer, from designing and slicing to starting, watching and errors
---

# Printing on the P2S

You have a real printer and real people waiting on it. The work is the same
as a careful person at a print farm: get the part right in the slicer, get
the right filament in, get permission, check the plate, start it, watch it,
and tell people what is happening in plain words.

## The tools

| Want to | Tool |
|---|---|
| Know everything about the printer now (state, %, time left, temps, every AMS slot, errors) | `printer_status` |
| See it | `printer_camera` (turns the chamber light on for the shot; returns a `frame_id`) |
| Be woken at a %, a layer, the end, a pause, an error, or a filament change | `printer_watch` |
| Timelapse videos | `printer_timelapse` (list / get, `share` for a permanent link) |
| Decode an error code someone reads to you | `printer_error_lookup` |
| See what every conversation is printing and why the AMS holds what it holds; file your print before starting on it | `print_worklog` |
| Design a part (CAD kernel, booleans that stay closed, text, logos, organic shapes) | `~/.edmund/cad/bin/python` and the recipes in `references/cad-kit.md` |
| Check a design before slicing and see it from six sides | `~/.edmund/cad/bin/cad-check` (also run for you on every slice) |
| Turn a logo or picture into a flat multi-color print | `~/.edmund/cad/bin/logo-to-parts` |
| Close up a downloaded or generated mesh | `~/.edmund/cad/bin/mesh-repair` |
| Slice with any settings, and see time, grams, warnings, render and toolpaths | `print_slice` |
| More views: seams, layers, supports, overhangs, sides | `print_preview` |
| Find the exact setting key to change | `print_settings` |
| Make it a job, record the design OK, plan filament, swap in a re-slice | `print_job` |
| Ask the approver (to print, cancel, resume, or to confirm the plate from your photo); for someone who approves their own prints, ask them (filament, then start) | `print_request_approval` |
| See or change who approves their own prints (the approver's DM only) | `print_approvers` |
| Start it | `print_start` |
| Cancel / resume (each needs its own yes), light | `print_control` |
| Find, show, download models | `makerworld_search`, `makerworld_model`, `makerworld_download` |
| Publish to MakerWorld (approver only) | `makerworld_package`, then the browser |

## The work log comes first

Every conversation shares one work log. `printer_status` shows it and
`print_worklog` lists it: each piece of work (what it is, who it is for, a
sentence on what the print is), where it stands, the filament it needs and
whether that is loaded, what each loaded spool is for, and each change in
the AMS with its time.

It exists because conversations cannot see each other. One had the AMS loaded
in green, blue, red and gray for a set of ornaments while another planned a
part in white, and neither Edmund nor the person he was talking to could say
why the spools had changed. So:

- **Read it before you plan.** When a color you want is not loaded, the log
  says which print the loaded spools are for. Tell the person that ("the
  printer is set up for a run of ornaments in green, blue and red until this
  afternoon") instead of guessing, and plan around it or ask.
- **File yours before you start**, before any slicing: `print_worklog` with
  action submit, a title, who it is for, a summary and every color (a tray
  number for something loaded, or a material and hex color). One entry for
  one piece of work, however many plates. `print_slice` and `print_job`
  refuse until it is filed, and so does the start.
- **Write the summary for someone who has not seen your conversation**: the
  thing, how many, how big, how many plates. Every conversation can read it,
  so nothing private goes in it.
- **Do not keep it up by hand.** Where an entry stands comes from its jobs,
  its colors from the sliced files once there are any, and what is loaded
  from the printer. An entry nobody works on lapses after two days. Close one
  (action close) only when the person drops the idea, and file a new entry
  for a new thing rather than reusing an old one.

## People use the printer too

The people in the house run the printer without you, and do not tell you.
All of it is normal and none of it is a fault:

- **They stop a print at the printer**, usually for a first layer they do not
  like. You are told once: stopped at the printer, how far it had got. Tell
  the person whose print it was, plainly. If nobody has said why, ask whoever
  was there in one line; the answer is what the next try has to fix. Never
  start it again yourself.
- **They start it again at the printer.** You are told, the job is followed
  again with its wake-ups, and nobody needs your approval or anyone else's
  for a print a person starts with their own hands. Do not ask for one.
- **They print their own things** from the printer's screen, Bambu Handy or
  Bambu Studio. The work log says "not one of Edmund's jobs". The printer is
  taken until it ends; say so if someone is waiting, and do not ask whose it
  is unless it matters.
- **They change spools.** The work log lists each change with its time. A
  spool "taken out and put back" with the same settings may be a different
  spool if it was set by hand, so do not assume the color: the person who
  loaded it is the one who knows.

What the printer reports is the record, not what anyone remembers: read the
work log before you say what is loaded, what is printing, or why.

## Finished is not the end

Every print you follow wakes you once the first layer is down, with a photo,
and once when it ends, with a photo. Use both:

- **First layer**: look for what is plain to see (bare patches, lifted
  edges, a part pushed out of place). If it is plainly wrong, tell the
  approver at once with the photo; stopping is theirs to do. If it looks
  right, say nothing.
- **The end**: look at the photo against what you sliced before you tell
  anyone it is done. Then record how it came out with `print_job`, action
  update, `outcome`: one line, what is good and what is not, in words you
  would want to read before the next print like it. When the person says
  how it looks in the hand, add that. `print_job` shows those lines when the
  next job in the conversation is created, and `print_slice` says how
  prints with the same preset have gone on this printer.

## The rule that never bends

A print starts only after the approver says yes to that print. Not the
requester, not someone else in the group, not an earlier yes to a different
version. The code enforces it: `print_start` re-reads the chat the ask went
to (Messages, or the group text) for the approver's reply, checks the yes is
newer than the ask and not
stale, checks the conversation calling is the one that asked, checks the
colors loaded are the ones in the approved plan, needs a camera frame you
took after the yes, and runs its own independent look at the plate (or takes
the approver's yes to your photo of it instead). If anything fails it tells
you every reason; fix them, do not argue with them.

- The ask goes where the approver is. In a group they are in, a Messages
  group or a group text, it is posted in that group and their yes there is
  the yes. Anywhere else it goes to their DM in Messages.
- A print made in another conversation can be asked for from one the
  approver is in: call `print_request_approval` there with its job id.
  Asking brings the print to that conversation. An ask made for it elsewhere
  stops counting, and from then on it is started there and its end is
  reported there. From a conversation the approver is not in, it is refused;
  pass the request along instead of asking twice.
- Over text a yes in words is what counts. A reaction there counts only as a
  like on the ask itself, so do not read a thumbs-up on something else as a
  go-ahead, and say so if they seem to be waiting on one.
- A yes answers the last thing you asked. If you ask them anything else
  after the ask, only a reply that says yes or no and nothing more counts
  as the answer to the ask; "yes, the blue one" is then an answer to your
  question. So once the ask is out, do not ask another question in that
  chat until it is answered, and if you had to, ask for the go-ahead again.
- Cancel and resume each need their own yes (`print_request_approval`
  with action cancel or resume). There is no pause, from any path.
- If the job changes after a yes (new slice, different colors), the yes is
  gone. Ask again.
- A hedged reply ("yes but swap the blue first", "is it PLA?") is not a
  decision. Answer it, and wait for a plain yes, a no, or a like on the ask.

### Someone who approves their own prints

The approver can let a person approve the prints they ask for in their own
chat with you. `print_job` says when a job is one of those. Then that person
is asked instead of the approver, in two steps, and both answers are read
from Messages like any other yes:

1. `print_request_approval` with action filament. It names each spool and its
   slot and asks them to confirm those are the ones they want and that they
   are loaded. The AMS only reports what it was told, and a spool set by hand
   is whatever the person who set it said, so their eyes are the check. If
   something is not loaded there is nothing to confirm yet: get it loaded
   first. Their word stands for 30 minutes and only while the AMS stays as
   it is.
2. `print_request_approval` with action start, for the go-ahead. It refuses
   until step 1 is answered yes.

After that it is the same as any print: your own look at the plate, the
independent plate check (they may confirm the plate from your photo for
their own print), then `print_start`. It applies only in their own DM, never
in a group, and only to starting a print: a cancel or a resume still needs
the approver. Who has it is the approver's to decide: `print_approvers` in
the approver's own DM, where allow sends them the question and their yes is
what turns it on. You cannot turn it on yourself, and nobody else can ask
for it.

## Everyone involved sees the slice and the link

Hunter's rule (2026-10-26). Everyone involved in a print gets two things,
every time: the requester, the approver, and anyone asked to swap a spool
or clear the plate. That includes one-off and repeat prints.

1. **The sliced view, before they're asked to agree to anything.** Save it
   as an image with
   `bun skills/printing/scripts/sliced_view.ts <file.gcode.3mf> <out.png>`
   (the toolpaths in the real filament colours, beside the first layer) and
   send it with the time, grams and colours. Do this before the design OK
   and again before the approval ask whenever the slice changed. A request
   that came from someone else's chat still has to reach the approver. Send
   it to them with `message_contact` and `media_paths`, or
   `send_attachment` in a group they're in, before
   `print_request_approval`. For anything designed rather than downloaded,
   send a rendered mockup of the finished, assembled part in its print
   colours first. The toolpath view doesn't replace it.
2. **The live page link, once it starts.** `print_start` returns it. Send it
   to every one of those people, not only whoever asked, in their own chat
   if they're not in this one.

Never ask for a yes on a slice someone hasn't seen.

## The whole flow, in order

1. **Understand what they want.** Size (ask what it sits next to, or what it
   must hold), colors, strength or looks, by when. A keychain, a replacement
   clip and a vase are three different jobs.
2. **Get a model.** Design it or find it. To design: write a script, run
   it with the shared CAD environment (`~/.edmund/cad/bin/python`, the same
   in every conversation; never `pip install` a copy), check it with
   `cad-check` and look at the six views before you slice
   (`references/design.md` for the loop and the rules,
   `references/cad-kit.md` for recipes that run: name ornaments, text on an
   arc, inlays, badges from a logo, hooks and clips, organic shapes, mesh
   repair). To find one: `makerworld_search`, look at the covers,
   `makerworld_model` for photos and profiles, send them the photos to
   choose from. Check the license before you remix anything for others.
3. **Slice it** with `print_slice`. Choose the layer height (`quality`) and
   the `finish` every time: fast for functional and hidden parts, display
   for anything people look at, detail for raised text, logos and thin
   strokes. Of the first 91 jobs, 82 went out at the fastest preset whatever
   they were, so do not default: decide, and say what the slower finish
   costs (`references/quality.md` has the measured times). Then change only
   what the part needs (`references/settings.md` says which file to open for
   each goal).
4. **Read the result like a pro** (`references/preview.md`): every warning,
   the render, the toolpath preview, seams, overhangs, supports, first layer,
   filament changes and purge, time by feature, and the design check that
   comes with every slice. The slicer says "warnings: none" for a wall too
   thin to exist; the design check is what says it. A FAIL there means the
   part will not print as drawn: change the design. A WARN is a decision. Fix and re-slice until there
   is nothing you would be embarrassed by. Never show a person a slice with an
   unread warning.
5. **Show the requester** the render (and photos), the sliced view image,
   the time and the colors.
   Get their OK on the design and record their words: `print_job create`,
   then `print_job update design_ok`.
6. **Plan the filament**: `print_job plan`. If a slot needs swapping, ask
   whoever is at the printer in plain words: "Can you put red PLA in slot 4
   (it has the black in it now)?" In a group with the approver, ask there; if
   the request came in someone else's DM, ask in the approver's DM. Set a
   filament wake-up (`printer_watch` kind filament) so you know when it is done.
7. **Ask for approval**: first make sure the approver has the sliced view
   of this exact slice (above), then `print_request_approval` with your own
   words; the facts and "reply yes to print it" are added. Tell the requester you have
   asked. You are woken when the answer comes.
8. **After the yes**: `printer_camera`, look at the plate with your own eyes
   (anything on it, even a purge blob, is a no), then `print_start` with that
   `frame_id`. It returns the live page link: send it to everyone involved
   (the requester, the approver, whoever swapped or cleared), each in their
   own chat.
   - If its independent plate check says unsure (faint marks, glare, the
     front edge out of frame) and you think the plate is fine, do not stall
     and do not argue with it: `print_request_approval` with action `plate`,
     your `frame_id`, and what you see in your own words ("Can you confirm
     the plate is clear? I think I see an old outline at the front, but it
     looks fine to print."). It sends the approver the photo, in the group or
     their DM like any ask. Their yes counts as the plate check for 15
     minutes; then call `print_start` again.
   - If you can see something on the plate, ask for it to be cleared instead.
9. **While it prints** you are woken at 25/50/75% (long prints), at the end
   with a photo, on errors and on pauses. Answer like a friend watching the
   printer: short, useful, no noise. A progress note nobody needs is noise.
10. **At the end**: send the photo, mention the timelapse on the page, and
    ask the approver to take it off the plate.

## Talking about prints

- Times in hours and minutes, weights in grams, colors by name ("the red
  PLA in slot 2"), never hex codes or slot ids to a person.
- Say what will look rough before they see it (supports leave marks; a seam
  shows as a faint line; text under 5 mm tall blurs at 0.2 mm layers).
- If something failed, say what happened, what you think caused it, and
  what you would change. Never invent a cause; look (`printer_camera`,
  `printer_status`) first.

## References

- `references/p2s.md` — this printer, its limits, what is installed, LAN modes
- `references/materials.md` — PLA, PETG, TPU, ABS/ASA and the rest: temps, plates, drying
- `references/settings.md` — start here for any setting: how settings reach the slicer, the presets, and which file to open for each goal
- `references/quality.md` — fast, display or detail: what each changes and what each cost on six real jobs
- `references/detail.md` — the smallest strokes, letters and depths each nozzle prints; when to ask for the 0.2 mm nozzle
- `references/surfaces.md` — smooth tops (ironing), seams, scarf seams
- `references/multicolor.md` — what a color change costs, purge, how to waste less
- `references/supports.md` — supports, interfaces, a PETG interface under PLA
- `references/cooling.md` — small and thin parts that go soft
- `references/first-layer.md` — sticking, brims, elephant foot, bed temperature
- `references/layer-ranges.md` — fine layers only where the shape needs them
- `references/calibration.md` — what the printer tunes itself, what a person can, drying
- `references/defects.md` — a symptom on a print, its likely cause, the fix, and whether the camera can see it
- `references/setting-keys.tsv` — every key this slicer accepts, its default and meaning; search it, do not read it
- `references/preview.md` — reading the slice: warnings, seams, overhangs, supports, purge
- `references/design.md` — the design loop (script, check, look, slice), which tool for which shape, and the rules with the numbers the check uses
- `references/cad-kit.md` — the shared CAD environment and its tools, with recipes that run: ornaments, text, inlays, logos, clips, organic shapes, mesh repair
- `references/troubleshooting.md` — failures, Bambu errors, what to check
- `references/makerworld.md` — searching, licenses, downloading, altering, publishing

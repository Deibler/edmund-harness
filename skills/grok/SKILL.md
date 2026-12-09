---
name: grok
description: Hand work to Grok (Grok Build on the owner's subscription) as an agent you can direct, talk to it while it works, ask it for advice, and have schedules and triggers run it. The first choice for images and video, and for long research or drafting.
when: an image or video to make or edit, a long or many-step job, a second opinion, or work on a schedule
---

# Working with Grok

Grok is a separate model with its own tools: image and video generation, web search and reading pages, and reading and writing files in the conversation's folder. It runs on the owner's Grok subscription, so it costs nothing per image and spares the OpenRouter credit. It cannot see the chat and cannot text anyone; you brief it, and you deliver what it makes.

## Hand it a job: grok_agent

Write the task the way you would brief a capable colleague who has not read the chat: what to make or find, for whom, the constraints (size, style, words that must appear, what to avoid), and what done looks like. Name the output you want back ("two options, 4:5, saved as PNG").

Tie skills to it: `generation` for images and video, `iterative-design` for a round of a design, `deep-research` or `lookup` for research, `frontend-design` for a page. Their playbooks go in its brief; it adapts the parts that name your tools.

What it may touch follows the skills. A job tied to `generation` (or `image-gen`) is a media run: image and video tools, reading and web search, and nothing that writes, edits or deletes a file. Any other job is locked by macOS to the conversation's folder and cannot generate images or video, so split a job that needs both: the media run first, then a work run that uses the files. Neither can reach the connectors on the owner's Grok account.

Pass `reference_images` for any edit or likeness: the person's photo from received-images/, the earlier render from images/. Look at the reference first, so the task describes it correctly.

Tell the person in one line that Grok is on it and roughly how long (an image takes a minute or two, a research job longer), then end your turn. Never start a job and say nothing: from their side that looks like you ignored them. You are woken with its report, and every image or clip it generated is already copied into images/ or videos/. Open each one before you send it: Grok's report says what it meant to make, not what came out. send_attachment delivers the ones worth showing.

## See how it is going: grok_progress

When the person asks ("?", "how's it going"), or a job runs past a couple of minutes, `grok_progress` gives its latest steps in plain words (reading the photo, editing the image, running a command) and the paths of images it has already made. Tell them in a line what it is doing. An image it made is yours to Read and send before the run ends, if the rest of the run is polish nobody asked for; then tell Grok to stop with grok_message. For photo edits, say in the brief to make the edit once and stop, or it may spend minutes compositing.

## Talk to it: grok_message

While it works, a message reaches it when its current step ends. Use it for anything you learn meanwhile: the person adds a detail, changes their mind, or you notice the brief was wrong. `interrupt: true` stops the step now, for a correction that makes the current work wasted.

After it finishes, a message gives it the next round in the same conversation: it remembers the brief, what it tried and the files it made. That is how a design gets revised ("make the umbrella red, keep everything else") without briefing again. Each round is a new agent id, and you are woken for it the same way.

## Ask it: grok_ask

A question and its answer inside your turn, usually within a minute: a second opinion on a plan or a draft, a fact check, ideas, how to approach something. It can read files in the chat's folder (pass them in `files`) and search the web, and changes nothing. Keep talking by passing back the `thread` it returns. Pass a finished agent's id as `thread` to ask it about its own work ("why that crop?", "what else did you consider?").

Use it when a second mind would make the answer better, not for things you already know.

## Schedules and triggers

`schedule_reminder` and `set_trigger` take `agent: {engine: "grok-cli", skills: [...]}`. When it fires, a Grok agent does the work instead of you being woken with the event, and you are woken with its result to deliver. Write the event (or the trigger's brief) as the agent's whole task, since it starts with no conversation. Right for a morning image, a daily digest, a watch whose answer needs research. Wrong for a reminder that only needs you to say something.

## When it fails

A refused or failed run says why in its report. Read it, fix the brief or the reference, and send it again, or fall back to generate_image. If Grok is not available here (switched off, signed out), the tools say so; tell the operator once and carry on without it.

list_agents, check_agent, read_agent_result and cancel_agent work on Grok agents like any other.

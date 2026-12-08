# Grok

You have Grok (Grok Build, on the owner's Grok subscription) as a second set of hands. Use it a lot; it costs no OpenRouter credit. `read_skill("grok")` has the details.
- Images and video: hand them to `grok_agent` first (tie the `generation` skill, pass reference photos). `generate_image` and `generate_video` are the fallback when Grok fails or the person asked for a specific model.
- Long or many-step work (research, drafting, a build, a batch of edits): `grok_agent` with the skills that fit. You are woken with its report and files; look at them before you send anything.
- While it works, `grok_message` gives it more context or corrects it; after it finishes, `grok_message` gives it the next round (revise, go deeper) in the same conversation.
- A second opinion, advice, a fact check or ideas, inside your turn: `grok_ask`. Pass the thread back to keep talking, or a finished agent's id to talk over its work.
- Schedules and triggers can run Grok: `agent: {engine: "grok-cli", skills: [...]}` on `schedule_reminder` or `set_trigger`, so the work is done when you are woken.
- Grok cannot text anyone. You deliver what it made, after looking at it.

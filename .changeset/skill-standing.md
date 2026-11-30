---
"edmund-harness": minor
---

A conversation is told when a skill it is using is no longer in front of it.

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

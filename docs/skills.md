# Skills

A skill is a markdown document that teaches the model a procedure. Until the
model reads it, it costs one line of the system prompt (the index, below,
which has a ceiling); it cannot run anything by itself, and adding one needs
no restart and no edit to any prompt. Skills are how this project grows
capability without growing the system prompt by more than that line.

The skills are a registry. Which skills exist is read from the folders under
`skills/` and their install records each time a turn starts, and everything
that names a skill to the model takes its list from one function,
`visibleSkills` (`src/skills/catalog.ts`). A skill written by a person, by
the model (`create_skill`) or by the curator is in the index, the list and
the version tracking from its first turn.

## How a skill reaches the model

Three things put a skill in front of the model, and each answers a different
failure that was measured.

**The index.** The system prompt carries one line for every skill the
conversation has: its name and the ask it is for (`src/skills/index-text.ts`,
from the optional `when:` in a skill's frontmatter). Before it, the model had
to decide to call `list_skills` to learn that a skill existed, and a paragraph
telling it to always look did not hold the rate: 2.3%, 1.5%, then 1.0% of
conversation turns loaded a skill in three successive months.

**The list and the read.** `list_skills` gives a line per skill with its
description, grouped by where it came from, and `read_skill` returns the full
text of one. Each line of the list says since when the skill has had its
present text and where this conversation stands with it, and the list opens
with any skill that has changed since the conversation read it. A list with
no dates could not answer "what is new".

**The standing note.** A read does not last. The text is in the conversation
until its memory restarts (a compaction, or a new conversation), and the
skill can be rewritten at any time. Of 71 chat and skill pairs on record on
2026-11-30, 68 had last read the skill before the chat's memory restarted,
and that day two chats made 15 print slices with no copy of the printing
skill in front of them. So when a tool that has a skill is called in a
conversation that does not have the skill's current text in view, the tool's
result ends with one line saying so, and naming `read_skill`:

| Standing | Meaning |
|---|---|
| never | No read on record (the usage log keeps about 90 days) |
| changed | The skill has been edited since the conversation read it |
| lapsed | Read as it is now, but before the conversation's memory restarted |
| current | Read as it is now, and still in the conversation |

The line is given once for a conversation, a skill and a text of it, until
the conversation's memory restarts again. It is a fact, not an order: a
skill's text runs to thousands of tokens and the model decides whether what
it is doing needs it. Nothing about it can stop or fail a tool call. Every
call of a paired tool is logged with its standing (`[tool] skill standing`),
which is the measure a count of reads never was: of the calls where a skill
applied, how many were made with it in view.

**The suggestion.** With `[skill_suggest]` on, a decision model reads each
incoming message against the skills the conversation has, one yes-or-no
question per skill with the skill's `when:` line as what it is for, in a
single request (`src/skills/suggest.ts`). A skill at or over the threshold is
named in that turn's envelope, beside the message, at most two. A skill the
conversation already has in view is not asked about. The request is made
once, at the start of the turn's preparation, and the answer is nearly
always there when the turn is ready for it; when it is not, the turn waits
`wait_ms` more and goes without. Late, failed or below the threshold all
mean no suggestion and nothing else.
Each decision is logged with its top scores and without the message
(`[skills] suggestion`). It is off by default because it sends message text
to the model's provider, though only to an endpoint that keeps none of it. The embedder that was tried for this in August
could not tell a right match from a wrong one at any score.

A skill's version is a hash of its whole folder, the frontmatter left out
(`src/skills/version.ts`). File times are never the version: a checkout moves
them and changes nothing.

What this does not reach: a skill whose scripts are run through the shell
passes no tool of the harness, so it gets the index and the list and no
standing note.

## Anatomy

A skill is a directory under `skills/` with a `SKILL.md` in it. Curator output
lives one level deeper at `skills/curated/<name>/` so generated playbooks stay
local to the deployment and out of git. The directory name is the skill name.
The loader reads two fields from the frontmatter, each a single line:
`description:`, and the optional `when:`, at most 100 characters, which is
the skill's line in the prompt's index (the ask it is for, written to follow
the name and a dash). A skill without `when:` is shown there by the start of
its description. Every tracked skill has one; `tests/skill-index.test.ts`
fails for one that does not. `create_skill` and `update_skill` take it, and
an edit that does not name it keeps it. Every other field you see in shipped
skills is there for humans.

```markdown
---
name: my-skill
description: One line that says what this does and when to reach for it.
when: someone asks for the thing this does
---

# my-skill

Instructions the model can follow cold. Name the exact tools to call, the
output you expect, and the mistakes to avoid.
```

Anything else in the directory, such as `scripts/`, `templates/` or
`reference/`, is yours to organise. Scripts are run by the model through its
own shell tool exactly as the skill instructs, with the working directory set
to the session's sandbox. Nothing installs dependencies for you, so a script
that needs a Python package needs a sentence telling the model what to check.

A test, `tests/skill-drift.test.ts`, pins that every skill has frontmatter
with a description and that every `tool_name(` a skill tells the model to call
actually exists.

## Where skills come from

| Kind | Written by | Visible to | Governed by |
|---|---|---|---|
| Shipped | the repository | every session | nothing; they are part of the project |
| Self | the model, mid conversation, through `create_skill` | that chat, or everyone if shared | the chat that wrote it can update or publish it |
| Curated | the curator, in the background | every session | usage based retirement and periodic review |
| Public | a person, by publishing a self skill | every session, body withheld until consent | the publisher, and each reader's consent |
| Marketplace | `install_skill` from an allowlisted GitHub repository | every session | operator approval when scripts are present |

The record for anything other than a shipped skill lives in
`data/state/installed-skills.json`. A skill scoped to one chat answers "no such
skill" from any other chat, so its existence does not leak.

## Consent

When one person publishes a skill, other people's conversations can use it.
The body is withheld until each reader has said yes. The consent module's own
header puts the reasoning well: a prompt rule saying please ask first is a
comment, and a comment cannot hold an invariant. So `read_skill` returns the
question instead of the body, and `confirm_skill_use` refuses unless a human
message arrived after the question was asked. That check reads the session's
last inbound timestamp from the database, a source the consent path does not
control. The publisher never needs consent for their own skill, and a group
where the publisher is present does not either.

Consent is revoked wholesale when a published skill is edited, unpublished or
retired.

## Publishing and the leak scan

`publish_skill` works only on a self skill, only from a DM, and only by the
chat that wrote it. Before anything becomes public it passes a scan for
emails, phone numbers, handles, street addresses and every known contact
name, assembled from the config, the address book and the person files. An
earlier version of the scan checked one contact and passed everything; the
current one treats unknown capitalised words as names. The same scan runs on
announcement text.

## The curator

Once a day, if enabled, a background pass reads a sample of recent human
messages across conversations and may propose at most one new skill, with
citations to the messages that justify it. A proposal must cite at least three
messages from at least two different chats and pass the leak scan. Curated
skills are instructions only, never scripts. They are written under the
gitignored `skills/curated/` directory because they belong to the local
conversation corpus, not the public repository. There is a hard ceiling on
how many can exist.

The same pass retires a curated skill nobody has read in thirty days and
reviews any that has been read three times, by looking at what people actually
asked in the half hour before each read. The curator's header states its
design goal: nothing here has to be kept current by hand, because the moment
it needs feeding it will stop being fed.

## Marketplace installs

`edmund skills install <name> <owner/repo>` fetches `marketplace.json` from an
allowlisted repository and walks the skill's directory through the GitHub API.
It refuses symlinks, submodules, files over a megabyte and directories over
two hundred files, and scans for a list of dangerous shell patterns. A skill
that ships scripts is installed but inert until `edmund skills approve`, and
`read_skill` prepends a banner telling the model not to run them until then.

## Shipped skills

Twenty nine skills ship in `skills/`. Roughly two thirds are general purpose:
delegating to agents and teams, deep research, generation and iterative
editing of images, video work, voice memos, GIF search, summarising links,
ghostwriting, troubleshooting a device from a description or a photo, sharing
a web artifact through a temporary public URL, iterative visual design, and
two design guideline references (one from Anthropic under Apache 2.0, one
that fetches Vercel's guidelines at runtime).

The rest are tied to particular hardware, services or places: a smart mirror,
a sky camera, a radar application, a household
kitchen ledger and a hiking brief generator. They ship as
examples of what a skill can carry. Expect to delete or rewrite them for your
own setup, and expect the ones that name a location to need a new one.

## Writing your first skill

1. `mkdir skills/my-skill` with a lowercase, hyphenated name.
2. Write `skills/my-skill/SKILL.md` with the frontmatter above. Keep the
   description to one line; it is the only text the model sees before deciding
   to read the skill.
3. Write the body as steps the model can follow with no other context. Name
   the tools. State the output format. List the failure modes you have seen.
4. Run `bun test ./tests/skill-drift.test.ts`.
5. Ask the assistant to do the thing. Watch the log for `read_skill`. If it did
   not read the skill, the description did not match how the request was
   phrased; fix the description before touching the body.

## Skills, tools, integrations

A **skill** is text the model reads. A **tool** is a typed function the model
calls, registered in `src/mcp/tools/` or an integration. An **integration** is
a package that can contribute tools, a daemon runtime and prompt instructions,
and can own skills so they disappear when it is turned off. A skill usually
tells the model which tools to call; the drift test keeps the two in
agreement.

A tool is paired with its skill in the keyed source, never in prose. An
integration's tools take the skills its manifest lists
(`instructions.skills`); a tool that ships with the harness names its own
with a `skill` field on its definition. The pairing is what the standing note
runs on, so "read the skill before you use these tools" does not have to be
written into a prompt and hoped for.

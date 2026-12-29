# Memory in view

What the assistant knows about a conversation has to be in front of it when
it acts. This page is about that half of memory: not what is recorded, but
what is seen. It was built on 2026-12-14, after measuring that the first
half worked and the second did not.

## What was measured

The complaint was repetition: in one long piece of work a lead was looked
into, ruled out, and then brought back as a new find twice more over five
days. The same shape turned up outside that work (advice given, corrected,
and given again two months later).

Every one of those verdicts had been written down within hours. Capture was
not the problem. Delivery was:

- **The prompt's copy of a long file showed a small, recent slice of it.**
  Across the eight person files over the 12 KB budget, 19 of the 158 entries
  of "What I've Learned" reached the prompt, and 10 of 76 of "Shared
  History". Open items were taken first and are the largest section of a
  busy file, so they took what was left.
- **A note written during a working session was seen once.** The prompt's
  copy is frozen while a worker is warm, so a new line reaches the model in
  one turn's envelope. A compaction then replaces that turn with a summary.
  The conversation above was compacted 58 times that week.
- **Most compactions carried no instructions.** In one week, 83 of 129 were
  the CLI's own, mid-turn, and only the harness's own `/compact` said what to
  keep.
- **Rules left the list without being wrong.** The consolidator answered
  with the whole list of ten and the section was replaced with it. Of the
  ten rules one file held, three had no trace in the file, the archive or
  recall two weeks later, and nothing on record contradicted any of them.
- **Recall is keyed on the message that came in.** A message that does not
  name the thing ("keep going") retrieves nothing about it, and the moment a
  verdict is needed is later anyway, when a search brings the thing up
  again. Thin messages are not the main cause of empty recall, though: of
  one conversation's 72 turns with nothing recalled, 58 were messages of
  seven or more words.
- **The note tool said "appended" either way**, and its description said the
  note would be in every later conversation with that person.

## What is settled

A conversation's file has a `## Settled` section: what was decided, ruled
out, already told, or done.

    - **2026-03-04** — [ruled out] harbour crane: It is the fishing quest's prop.

The line is built from parts (`settle(status, about, note)`), so that it has
a name. The name is what makes it findable without anyone asking: settling
the same name again replaces the entry, and anything that names it brings it
back.

Where an entry is put in front of the model:

| When | How |
|---|---|
| Every turn | The prompt's copy keeps settled entries straight after the principles, newest first, in an allowance of their own (a quarter of the budget, on top of it) |
| A message names it | The entry is added to that turn's envelope |
| A tool call or its result names it | The entry is added beside the result, through the watch's `PostToolUse` hook |
| After a compaction | Entries and other notes written since the prompt was built are added back, from the file |

Matching is on the name's words, close together, in any order and form,
against one conversation's own short list: every word of a name of up to
three, all but one of a longer name (a model's names run long, and the last
word is often the kind of thing it is). It is not a similarity search:
against everything said, 22 to 32% of one conversation's replies in a week
were within 0.85 cosine of an older one, nearly all routine. A line beside a
result is a fact, not an instruction, blocks nothing, and is shown once
until a compaction takes it away.

Two things keep it quiet. Old finished work (a `done` entry that has aged
into the archive) is shown when a person's message names it and not beside
a tool result, because a project's files name what the project has finished.
And a name is checked for being a topic: one or two words that the
conversation's notes use on five or more different days. The backfill does
not write such an entry, and `settle` writes it and says so.

Replayed over two weeks of one busy conversation with the 496 entries made
from its older notes (2026-12-14): a note on 20 of 437 tool calls before the
finished-work rule, about half of them finished work, and on 4 of 297
incoming messages. The transcripts kept on disk hold a fraction of the tool
calls that conversation made, so that is a rate and not a count. Matching
takes 0.3 ms on an ordinary result and 4 ms on a 200,000-character one.

An entry stays in the live file while it is among the newest thirty and
younger than 45 days. Past either, the size gate can move it to the archive.
It leaves the prompt and nothing else: the matcher reads the archive too.

Who writes them: the model, when a thing closes, and the maintainer after
each conversation as a backstop. The maintainer never replaces an entry the
model wrote under the same name and status.

### Older history

Notes written before this have no names. `scripts/settled-backfill.ts` reads
a file's dated notes, live and archived, and asks the consolidation model
which show something closed. An entry is kept only if one note of the date
it cites, or the day either side, has every word of the entry's name, and it
never replaces one already there. Batches are answered apart, so one thing
can come back under two names: of two entries for the same day where one
name's words are all in the other's, or most are shared, one is kept, the
one of two or three words. Names that differ by a number are two things. On
one long file (1,652 dated notes, 717 entries proposed over two runs) 91
had no note to stand on, 214 were a name already taken or a second name for
the same thing, and 13 were topics; 399 were written. The newest thirty of the last 45 days go
to the live file and the rest straight to the archive, where they cost the
prompt nothing. Without `--write` it changes nothing, and `--save` with
`--from` writes exactly the entries a dry run showed.

## Rules stand until contradicted

The consolidator's list is numbered when it is shown, and the answer has to
account for every rule in it: kept (word for word, with its number),
revised (a successor that names the number), or retired with a reason.
`contradicted` drops a rule. `displaced` moves it to `## Standing Rules`,
which is still in the prompt. A rule the answer does not mention is treated
as displaced, so a forgetful pass loses nothing. The standing rules are
bounded at twenty; the oldest go to the archive.

## The prompt's copy

In order, until the budget is spent: the principles whole; settled entries
in their own allowance; the profile; the dynamic; then every other section
in turn, an entry at a time (standing rules from the top, the rest newest
first, open items two to a round). No section waits for another to finish.

## Receipts

`remember_about_person` says whether the note is in the prompt's copy
("in view", "in view for now: 12 of 80 shown", "NOT in view", or "that is
another conversation's file"). `settle` says what it replaced.

## Compaction

The CLI's own compactions now get the same instructions as the harness's
`/compact`, through a `PreCompact` hook, and the instructions ask for every
verdict with its reason. After any compaction two `SessionStart` hooks add back
the thread and the notes.

Since 2026-12-29 the same hook, before either kind, writes the stretch about to
be summarised to `.record/` in the conversation's folder, and the notes say
where it is. A conversation without file tools has `search_work_record`
instead. Records are kept for 30 days.

## What was checked before it went in

- **Each guard fails when its line is broken.** 37 breaks, one at a time in
  a copy of the tree; seven slipped past the first tests and have tests now.
- **The hooks, on the real CLI (2.1.346) with a worker's real settings.** A
  result that names a settled thing carried the entry, the next one did not
  repeat it, and after an automatic compaction both entries written since
  the prompt came back. The instructions hook ran on an automatic compaction
  and not on a manual one.
- **Before and after, on the worker's model, effort and prompt.** Two
  made-up cases, eight trials an arm, one turn each: a message comes in, the
  assistant reads a file, and replies. A lead ruled out four days earlier and
  out of the prompt's copy came back as a lead in 8 of 8 replies before and
  0 of 8 after. A supplier sworn off five months earlier, in the archive,
  was recommended in 8 of 8 before and 1 of 16 after (in that one the note
  did not arrive; why was not captured). Both arms assume recall did not
  bring the note back, which is the failure that was measured.
- **The rules pass, with the consolidation model.** On copies of four real
  files neither version lost a rule in one pass, so the loss measured over
  two weeks is not reproduced by a single run. On a made-up file whose new
  notes contradicted one rule and established another, the contradicted rule
  was replaced, the new one added, and the rule that lost its slot moved to
  the standing rules.

## Reading how it is going

    bun scripts/memory-readout.ts --days 7

It prints how much of each long file the prompt shows, what the note
receipts said, how often settled entries were shown and from where, what
became of the rules in each consolidation pass, compactions by kind, and a
count of incoming messages that read as "you already told me". How to read
each number is in the script's header, written before its first run.

## What it does not do

- It cannot see a reply before it is sent. The final text of a turn passes
  no hook, so nothing checks a draft against the list; a pre-send verifier
  was looked at and is unproven.
- The line beside a tool result rides the security watch's hook. With
  `[watch] mode = "off"` there is no hook and no line; the other three
  placements are unaffected.
- A sub-agent has no file of its own. What it reports is matched when the
  conversation that started it reads the result.
- It does not change recall's query or floor.

## Where to read the code

| File | What it holds |
|---|---|
| `src/persona/settled.ts` | The entry's format, writing, and matching by name |
| `src/persona/settled-beside.ts` | The line beside a tool result or an incoming message |
| `src/persona/after-compaction.ts`, `scripts/post-compact-notes.ts` | Notes added back after a compaction |
| `scripts/pre-compact-instructions.ts` | Instructions for the CLI's own compactions |
| `src/persona/standing.ts`, `reconcile` in `src/persona/consolidate.ts` | Standing rules and the accounting |
| `src/model/subject.ts` | The prompt's copy |
| `src/persona/in-view.ts` | Receipts, and coverage for the read-out |
| `src/persona/settled-backfill.ts`, `scripts/settled-backfill.ts` | Names for older notes |
| `scripts/memory-readout.ts` | The read-out |

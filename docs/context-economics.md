# Context economics

[costs.md](costs.md) is the operator page: what you pay for and how to measure
your own curve. This page is the argument that cost shaped the architecture,
and the four places where the intuitive decision is the wrong one.

Absolute figures are deliberately absent. Your model, your conversations and
your prices differ, and a number in a README is wrong the day either changes.
What transfers is the shape, and `data/db/spend.db` records the CLI's own reported
cost for every model call so you can derive your own.

## The one fact everything follows from

The prompt is rebuilt on every turn. Nothing in it is paid for once.

That sounds obvious and is routinely ignored, because the natural unit of
thought when adding a feature is the feature. The natural unit of cost is the
turn, and the two are related by a multiplier that depends entirely on which
layer you put something in.

| Layer | Paid on |
|---|---|
| System prompt, `SOUL.md` | Every turn of every conversation |
| Person file, operating principles | Every turn of one conversation |
| Domain notes, archives | Only the turns where recall surfaces them |
| Skills | Only the turns where the model reads one |

Measured across a real deployment, the top row costs on the order of fifty
times the second for the same token. So "where does this belong" is a pricing
question before it is an organisational one, and the default answer is the
narrowest layer that still works.

This is why `remember_about_self` caps a note at 500 characters while a person
file is allowed kilobytes, why standing subject knowledge goes into domain
notes that are reachable rather than resident, and why the archiver exists at
all.

## Wrong lever 1: raising the compaction threshold

The setup that makes this tempting: a deployment compacting at a fraction of
the model's context window. It looks like leaving most of the window unused for
no reason, and the obvious response is to raise the threshold.

Measure first. Median cost per turn rises steeply with context, and the gap
between the smallest and largest brackets is several times over, not a few
percent. Separately, the turn immediately after a compaction cost about two and
a half times a normal turn, because compaction rewrites the cached prompt
prefix and converts cheap cache reads into expensive cache writes.

Both facts push the same way, and it is not the way the intuition points.
Raising the threshold does not avoid a cost, it relocates every subsequent turn
into a more expensive bracket and holds it there for as long as the conversation
stays large. The one time cost of a compaction is smaller than the recurring
cost of never compacting. Compacting early looks absurd and is correct control.

The lever that does work is shrinking fixed overhead, which is the whole
content of the section above.

There are two compactions, though, and the argument is about one of them. The
threshold in `[claude.auto_compact]` is the size a conversation rests at: the
harness acts on it between turns, when nobody is waiting. The CLI has a limit
of its own and acts on it in the middle of a reply. That one is a last resort,
so it is worked out from the threshold (half as much again) and not set beside
it. When the two were set separately they drifted to within a few percent of
each other, the CLI got there first nearly every time, and each time a person
waited about a minute for it. Letting a reply finish costs little, because
reading a cached prefix is cheap at any length and the harness compacts as soon
as the turn is over.

What does matter is how much a compaction leaves behind, because that decides
how soon the next one comes. A summary asked to keep everything carries the
previous summary forward and adds to it, until a conversation comes out of a
compaction nearly as large as it went in. So the summary has a set length, and
the stretch it replaces is written to disk in the conversation's own folder
first, where the model can search it. Neither half works alone: on 90 questions
about three real conversations the long summary answered 80, a short one 76, and
a short one with the record 83 and 85.

Every kind of turn is sized when it ends, not only a person's message: scheduled
jobs and finished background work grow the same conversation. A conversation that
starts high after a compaction is given up to 100,000 tokens of room before the
next, and never so much that the CLI's own limit comes first.

## What a compaction puts back

A compaction is not only a summary. Claude Code also carries over the user's
earlier messages word for word, the first and the newest, up to about 130,000
characters. It does not say so in its documentation. To it, everything the
harness writes is a message from the user: the recent thread, what recall found,
a note that changed, the text of a scheduled job. Across twenty conversations,
7.5 percent of what was carried over was anybody's own words, and the rest was
context that had been useful for one turn, weeks ago.

So a turn has two parts. The header and what people said stand in the open. What
the harness adds goes in an aside (`src/util/aside.ts`), at the start or the end
of the turn, which the model reads on that turn and a compaction leaves out.
Where it stands matters: an aside in the middle of a turn is carried over like
everything else.

The summary, the record on disk and the recent thread already cover what is left
out. On 90 questions about three real conversations, answers were as good
without it (79 right against 81, which is within the noise of the test).

This is Claude Code's behaviour and can change with any update, so each finished
compaction logs how much was carried over (`kept_messages`, `kept_chars`) and
warns when the harness's own text is in it.

## What keeps the cache alive

The cached prefix is reused only while it is byte for byte the same, and writing
it costs forty times what reading it does. Two rules follow. Whatever is in the
system prompt is worked out from the conversation and never from who started the
turn, so that a message and a scheduled job see the same bytes. And the one hour
cache is for conversations that wait for a person: sub-agents, background calls
and jobs in a session of their own use the five minute one, which costs less to
write.

## The half of the prompt nobody wrote

The prompt's own text is under a tested ceiling. What the CLI sends beside it was
not measured until 2026-12-29, and it was the larger half: of 58,000 tokens at the
start of the operator's conversation, 32,000 were ours. The CLI's list of plugin
and bundled skills was 6,900, and five of its built-in tools, none of them of use
to an assistant in a chat, were 5,400. Naming those tools in
`disallowedBuiltinTools` takes their definitions out of the request, and with the
`Skill` tool gone the list goes too. Plugins are reached through the harness's own
skill list (`src/skills/plugins.ts`).

Every sub-agent starts with the same things, so it saves there as well. To see
what a request really holds, read the `api-request-shape` line in the
conversation's transcript.

## Wrong lever 2: assuming prompt caching makes the prefix free

Prompt caching skips re-tokenizing. It does not skip re-uploading.

Every retained image content block rides in the HTTP body of every API round
trip of every turn for the life of the session. A conversation that has
received a few dozen voice notes, reference photos and screenshots accumulates
a session transcript where the base64 payload dominates, and the cost is paid
on every single turn afterwards, silently, with no error until the session
crosses the 32 MB request wall and every resume fails at once.

So there is a size sweep on the session transcript itself, separate from
context compaction. It replaces old image blocks with a short text placeholder,
oldest first, stopping as soon as the projected size is under target. The soft
limit sits far below the hard wall on purpose, because the point is not to
avoid the wall, it is to keep the per request payload small continuously.

Nothing is lost: the original file is still on disk in the conversation's
sandbox, and the model can read it again if the conversation returns to it. The
newest images, which are the ones a conversation is usually actually about, are
the last to go.

## Wrong lever 3: one set of numbers for two CLIs

The harness can drive Claude Code or Codex. They were originally sharing one
set of tuning values, which were correct for one of them. An effort setting
tuned for Opus was handed unchanged to a reasoning model that spends it very
differently, and a context window was passed explicitly to a CLI that knows its
own.

Two rules came out of that. Codex specific overrides fall back to the Claude
values, so a deployment that never sets a `gpt-*` model is unaffected by the
block existing. And an explicit context window is not passed at all: the CLI's
own metadata is right today and still right when the model changes, whereas a
hardcoded number is a maintenance obligation that will eventually be wrong
without telling you.

The general form is worth stating on its own. **A fix that requires a number to
be maintained will eventually be wrong.** Prefer deleting the constant to
correcting it.

## Wrong lever 4: paying a large model to decide whether to speak

Proactive outreach could reasonably be a timer and a model call. That design
pays for a judgment on every tick, including the overwhelming majority of ticks
where a deterministic rule already knows the answer is no.

So the proactive path is two stages. Six pure functions run first, cost nothing,
and short circuit on the first failure: enable, active hours, cooldown, weekly
cap, engagement decay, per topic cap. Only a tick that survives all six reaches
a model. Every gate failure is written to a decisions log with its reason, so a
quiet week is explicable without having spent anything to explain it.

The same instinct routes satellite work by what the work actually is. The
maintainer and the prescreen run on small models because extraction is
mechanical. Consolidation is judgment and wants a larger one. Getting this
backwards is easy and expensive in both directions: a large model doing
extraction wastes money, a small model doing consolidation produces principles
that are just observations reworded.

## The warm pool

Resident workers keep one process per active conversation, fed a turn at a time
on stdin. The reason is the cached prompt prefix: a cold start re-reads it, a
warm worker does not.

The pool has one property worth knowing about because it looks like a bug.
Worker binding is sticky and upgrade only, so a conversation that has been doing
browser work stays bound to a worker that carries that capability rather than
being handed a cheaper plain one. That is deliberate. The alternative churns
workers, and a churned worker costs a cold prefix read, which is more than the
capability was costing to carry.

A conversation with no warm worker gets one while its text is still being held.
The pause that waits for a second message is about as long as a process takes to
load, so the load is mostly over by the time the turn has its prompt. Nothing is
sent to the model before the turn, so a start that is not used costs a process
and no tokens.

## The ledger records, it never estimates

Every model invocation in the system writes one row to `data/db/spend.db`:
timestamp, conversation, subsystem, model, duration, context tokens, cost. A
daily rollup is written in the same transaction so dashboard queries never scan
the raw table.

The cost figure comes from the CLI's own result event. If the CLI does not
report one, the row records nothing rather than a guess. An estimated cost
column is worse than an empty one, because it will be trusted and it will be
used to make exactly the kind of decision this page is about.

Subsystems are an open set: `turn`, `cron`, `recovery`, `agent`, `ghost`,
`ghost-prescreen`, `maintainer`, `catch-up`, `research-planner`, and whatever a
new caller tags itself. That is what makes it possible to ask which part of the
system is actually spending the money, which is rarely the part you would
guess.

## Measuring your own

The query in [costs.md](costs.md) buckets turn cost by context size against
`data/db/spend.db`. Run it before changing anything about prompt composition, and
again afterwards. The first run is usually surprising.

Two habits behind everything on this page:

- **Measure before theorising, and again before acting.** Both wrong levers at
  the top of this page were confident, well reasoned recommendations that the
  numbers reversed.
- **Distinguish no evidence from evidence of absence.** A metric that goes
  quiet after a change is not proof the change did it. Check the sample size
  and the pre change baseline first.

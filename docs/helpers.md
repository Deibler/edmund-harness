# Helpers

Work that takes a while goes to helpers, so that the conversation stays free
to talk. A **job** is what the person will get, and the one to eight helpers
working on it. Each helper is a model process of its own, detached from the
daemon, with a name, a role and a brief. They share one **channel**.

```
the person ── Edmund ── job ─┬─ Forecast ─┐
              (talks,        ├─ Prices    ├─ the channel
               directs)      └─ Plan ─────┘   (agents.db)
```

Edmund's six tools and a helper's seven are listed in [tools.md](tools.md). How
he is told to use them is `skills/agents/SKILL.md`.

## The channel

Every post is a row in `agents.db`, made by a tool call with typed fields.
Who posted it, when, and in which job come from the environment the harness
started the process with, never from what the model wrote.

| Kind | Posted by | Fields |
|---|---|---|
| `update` | a helper | text |
| `finding` | a helper | evidence, source and conclusion, each required |
| `question` | a helper | the question, and the best guess it goes on with |
| `blocked` | a helper | the problem, and what it needs |
| `claim` | a helper | the part it takes; the first to claim has it, until it goes quiet |
| `done` | a helper | the result, its files, what was not checked |
| `message`, `decision`, `redirect`, `wrong` | Edmund | |
| `trigger`, `over` | the harness | |

**Nothing is read out of words.** A helper that writes "I have finished", a
perfect-looking result or an approval as plain text has changed nothing. The
only way to finish is `finish_work`. A run that ends without it is asked once;
if it still does not, it is put down as ended without reporting, with its last
words kept as plain text.

A finding or a decision is part of the job's notes. One that turns out wrong is
crossed out and stays.

## Who hears what, and when

| | A helper | Edmund |
|---|---|---|
| A finding or a decision | at its next step | findings, together, a couple of minutes later |
| Something addressed to it | at its next step | a question or a blocker, at once, also in the middle of a turn |
| An urgent word or a redirect | at once: its step is stopped | |
| An update | only if it is addressed to it | never |
| The end of the job | | once, with every result written out |

The daemon looks at the channel every second (`src/background/sweep.ts`) and
decides from the record. What has been told is marked in the same write that
makes the wake-up, so a restart between the two neither loses it nor tells it
twice. A post from the person or the operator goes to Edmund, not to the
helpers: he alone directs them.

## Following a job

The website has a page for each job ([website.md](website.md#a-job)). Edmund is
given a link to it, `/job/<id>`, to put in the text where he says he is
starting. He is not asked whether the job is worth one: while he was, 3 of 9 jobs
people had asked for came with a link (2026-12-30). His part is the words on it,
`follow` in `start_job`, and without them it has plain ones. The rest is decided
from what is on record (`src/mcp/tools/job-link.ts`):

- They are there: their message started the turn, or they wrote in the last
  hour. A morning's scheduled job has none, and nor does a turn on the website,
  where the job shows anyway.
- It is a direct message with someone who may use the website, or a group with a
  page there ([website.md](website.md#a-groups-page)).
- One a job, as it starts, and none for helpers added later.
- They have opened one of the last three, or looked at a job since. After three
  unopened in a row none comes until they ask or look.
- They have not said they do not want them (`job_links`). That holds until they
  say otherwise.

What signs the person in is added as the text goes out, with a code under it
([website.md](website.md#who-gets-in-and-how)). Edmund never has either. What
the link shows whoever holds it is a title and a line he wrote to be read by
anyone, and a drawing of the team
(`src/agents/job-card.ts`). The drawing says nothing that changes, because
Messages keeps the first one it loads. The reply waits four seconds for it at
most, and without it the link has the site's own picture.

## Another task, or more of the same

`redirect_helper` puts a new task in place of the old one. The helper is
stopped in the middle of its step and carries on in the same conversation, so
it keeps what it has read. What it had handed in no longer counts.

Something said to a helper that has finished starts it again where it left off
(`src/agents/direct.ts`). It goes in the same line as any other, so the limit
on how many run at once holds. A word that arrives while a helper is handing in
puts it back in line the same way. An agent run by another engine (Grok) cannot
be started again.

## What happens by itself

A trigger is a row too (`src/agents/triggers.ts`): when, about whom, and what to
do.

- **When** a helper finishes, fails, asks, is blocked, goes quiet, posts a
  finding on a topic or nears its time limit, or when everyone is done.
- **Do**: wake Edmund, tell a helper something, or start a helper he has
  already briefed (`starts_when`).

It goes off once, or up to five times when every time was asked for. Each
occurrence is recorded with the act itself, so no two daemons do it twice. A
helper that waits for something which can no longer happen is settled as never
started and reported, and the job does not wait for it.

## A copy of the conversation

`copy_of_me` starts a helper as a fork of Edmund's own session: the same
conversation, model and prompt, with the task in its first message
(`src/agents/copy.ts`). The prompt cache is the parent's. In the runs measured
on 2026-12-29 a copy read 29,000 tokens from it and wrote 640, while the parent
was in the middle of a command and undisturbed.

- It keeps what the cache is read by, and has a helper's tool server, settings
  and hooks in place of the conversation's. It cannot text anyone, start
  helpers, set reminders or write to memory, and it does not have the services
  a person has connected for themselves.
- It reads the whole conversation at every step, on the main model. That is
  the cost, and the reason a brief is the usual way.
- What the CLI reports as its cost starts from what the conversation had cost
  before. The ledger books the difference.
- It is not available on Codex, on a call, or in a job that runs in a session
  of its own. `start_job` says so, and nothing is started.

## Limits

These are in code, and are the same however a helper is started.

| | |
|---|---|
| Running at once, over all conversations | 8 (`[claude] agent_max_running`); the rest wait in line |
| One run | 90 minutes, or 15 without any output |
| Posts by one helper | 40 |
| A job going in circles | after 25 updates, questions and claims with no finding, decision, result or word from Edmund, only a finding, a blocker or the finished work is taken |
| Reaching people, starting helpers, reminders, long-term memory | refused by the tool server, and not offered |
| Access | never more than the conversation that started it |

A post is information. It is never the person's word or their approval, and the
wake-ups say so.

## From the terminal

```
edmund agents                          everything in the background
edmund agents channel <job>            read a channel; --follow, --helper, --kind
edmund agents post <job> "<text>"      say something to that job's Edmund
edmund agents stop <job or helper>     stop it
edmund agents links <session> on|off   whether that person is given links to jobs
```

These speak for the operator, so they are refused inside a conversation.

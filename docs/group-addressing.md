# Answering group messages that forget his name

In a group chat the assistant speaks only when a message says his name. People
forget it. They ask a follow-up to something he just said, swipe-reply to his
message, or misspell "Edmund". Over 90 days to 2026-09-24, senders had to point
at an ignored message with a bare "Edmund^" 32 times, and 31 of those were
within five minutes of him speaking.

The missed-name check (`[group_addressing]`, off by default) lets small
classifiers wake him for those messages. The split of responsibility:

- **Code** picks the candidates and enforces the limits.
- **Two decision models** (`typesafe/jev-1.16` and `google/gemini-decision-2`,
  through OpenRouter) judge whether each candidate is for him. Their answers
  are averaged.
- **The assistant**, once woken, decides whether anything needs saying. The
  note he gets says he was not named and that `KEEP_QUIET` is his call.

This page is the approach and the measurements behind each number. The code is
`src/gating/address-check.ts`; the config keys are in
[configuration.md](configuration.md#group_addressing).

## Candidates

Only a group message the gate turned away for not naming him can be a
candidate. Messages from unregistered groups, DMs, and his own messages are
never sent to a model. A candidate is one of:

| Reason | What code checks |
|---|---|
| `reply-to-assistant` | A swipe-reply whose parent is his message (`thread_originator_guid`) |
| `name-like` | A word within two edits of one of his names of six letters or more ("Edmudn", "edmun"), or one edit of a name of five |
| `answers-question` | His last message ended in a question, within the hour, with fewer than three messages from others since |
| `after-assistant` | Arrived within `window_minutes` of his last message |

Both inbound paths run the check: the live watcher, and the boot catch-up.

Two things code rules out, measured on 2026-12-30:

- **Everyday words near a short name.** With two edits allowed from a
  five-letter nickname, "just" was 134 of the 161 labelled nominations. One
  edit from a five-letter name kept every real misspelling, dropped 98
  pointless checks and lost one real message, a link sent 39 hours after he
  last spoke.
- **Reactions.** The watcher turns a tapback into words, and 134 of 952 checks
  were tapbacks. One on his own open question can be the answer and is still a
  candidate; the other 130 were not.

## What the models are told

They get a small structured state, not a transcript:

- the assistant's name and the names he also answers to;
- the last eight messages, each with its sender, how long ago it was sent, and its text;
- the new message, and the parent message if it is a swipe-reply;
- the seconds since he last spoke.

Senders become "Person A", "Person B": handles never leave the Mac.

Each then answers two yes/no questions, each with criteria and invented examples:

- `addressed`: is the message said to him?
- `wants_reply`: does the sender want him to reply or act?

**Short context on purpose.** Longer history made Jev 1.13 worse. On the same 87
labels, the area under the curve fell from 0.907 with 6 lines to 0.862 with 20
lines, and adding the group's culture notes gave 0.866.

**One fact code adds: the message opens with someone else's name.** Because
senders are letters, a model has no way to know that a message opening "Sam
who's playing Sunday?" was said to Sam, a member of the chat. On
2026-09-24, right after the sender had been talking to the assistant, Jev woke
him for exactly that message at 0.86.

Code now checks locally whether the first word is the first name of another
member, from the address book. It sends only
`latestMessage.opensWithNameOf: "someone else in this chat"`, never the name
or the member list. On the labelled set, that message dropped to 0.03 "said to
him" and 0.13 "wants a reply", with nothing else getting worse.

## The wake rule

The score is one number: "said to him" and "wants a reply", averaged over both
questions and both models. He is woken when it reaches `wake_threshold` (0.5),
whatever made the message a candidate.

Averaging the questions replaced three thresholds. A plain thanks is said to
him and wants nothing; a friend asking a friend wants a reply, but not his. Each
question alone is fooled by one of those, and the average by neither.

**When one model gives no answer**, the other must reach 0.8. At that bar either
one alone was wrong no more often than the pair. With no answer at all, the
message is dropped.

Measured 2026-12-30 by running the checker itself over the live candidates of
2026-09-25 to 12-30, in order, streak budget included. The labels are one
reader's: 187 needed an answer, 125 were said to him and needed none, and 469
were not for him.

| Rule | Needed an answer | Said to him, needed none | Not for him |
|---|---|---|---|
| Jev 1.13, 0.7 / 0.5 / 0.7 (the first thresholds) | 163 | 26 | 15 |
| Jev 1.13, 0.5 / 0.3 / 0.6 (loosened by config) | 165 | 32 | 39 |
| The pair at 0.55 | 174 | 39 | 5 |
| **The pair at 0.50 (now)** | **179** | **51** | **11** |
| The pair at 0.45 | 180 | 64 | 18 |

Under today's settings the replay agreed with the live log on 193 of 194
decisions. It cannot show how a chat would have gone on after a different
answer.

**The middle column counts.** Once woken he nearly always texts: 23 of the 24
that needed no reply got one within five minutes, and so did 11 of the 14 that
were not for him. So the threshold is what keeps him from being tiresome, not
`KEEP_QUIET`. When "wants a reply" is under 0.5 his note now says the message
reads as needing no answer and that a tapback is often enough. That line
would have been on 23 of the 51 and on 3 of the messages that did need one.
Whether it changes what he does is not measured yet.

## Choosing the models

Twenty-six decision models with a zero-retention endpoint were given the same
two questions about the same messages on 2026-12-30. The ones that matter, by
area under the curve ("subtle" is the 160 messages the models disagreed on
most):

| Model | All | Subtle | $ per 1,000 |
|---|---|---|---|
| Jev 1.16 and Gemini Decision 2, averaged | 0.996 | 0.966 | 0.12 |
| `google/gemini-decision-2` | 0.993 | 0.948 | 0.09 |
| `perplexity/guardian-1-decider` | 0.991 | 0.942 | 0.02 |
| `typesafe/jev-1.16` | 0.990 | 0.940 | 0.03 |
| `typesafe/jev-1.13` (before) | 0.984 | 0.912 | 0.05 |
| `openai/gpt-6-luna-decisions` | 0.953 | | 0.11 |

The top single models are too close to rank on this many messages. The pair wins
because the two fail differently: Jev 1.16 is generous and Gemini is strict. A
pair of similar models gained less (Jev 1.16 with Guardian, 0.993).

## Runaway misfires: the streak budget

A wake can feed itself. Each message he sends opens a new `after-assistant`
window, including one sent because Jev woke him. After a misfire, people react
to what he said, and those reactions really are said to him. With nothing else
in the way, a misfire can chain.

History cannot measure this. Before this check, he never answered an un-named
message, so no conversation ever reacted to a misfire. So the guard is
structural, not a score.

**The streak** is the run of `after-assistant` wakes in a chat since someone
last addressed him on purpose: said his name, or swipe-replied to one of his
messages.

**The budget.** Each wake in the streak costs 1 minus its measured rate, and
the sum is the number of wrong wakes to expect. A new wake is allowed only
while that sum stays within `streak_budget` (0.6).

| Run | Cost per wake | What happens |
|---|---|---|
| Confident (0.9+, rate 0.99) | about 0.01 | A real back-and-forth is not slowed |
| Middling (0.5-0.6, rate 0.81) | about 0.19 | Three are allowed and the fourth is not |

The rate is how often a message with that score was really said to him,
smoothed as (yes + 1) / (n + 2). It comes from the table the calibration script
writes, because the scores are a steep curve and not probabilities. At 0.5 the
budget stopped nothing in the replay; it is there for the run that has not
happened yet.

The streak resets when someone says his name or swipe-replies to him. It never
resets with time, because in a real runaway the errors reinforce each other.

**Derived, not stored.** Each check reads the streak from the records:

- chat.db gives the last message that named him or swipe-replied to him;
- `data/state/addressing.jsonl` gives the wakes after it, with the rate each was
  judged at.

A restart loses nothing, and there is no counter to drift. Checks in one chat
run one at a time, so two messages arriving together cannot both spend the same
budget.

**He sees the streak too.** From the second wake in a run, his note says it is
the Nth message in a row he was woken for without his name, and that the
longer the run, the likelier one of them was never for him.

**What the budget does not catch** is a confident mistake. A message in
a band that is right 95% of the time passes. The
`opensWithNameOf` fact fixed the one such case seen live; the next will need a
better input, not a lower budget.

## Tried and rejected

| Idea | Why not |
|---|---|
| A second model watching the first for runaways | No runaway exists to calibrate it against. It would read the same messages and likely share the same blind spot (untested). And "N wakes since anyone said his name" is a count, which code gets exactly right |
| A `choice` question, "who is this for?" (assistant / someone else / everyone) | It separated worse than `wants_reply` (0.926 against 0.947 area under the curve). As a second condition it left 16 wrong wakes where the `addressed` floor leaves 12 |
| `addressed` alone | A plain thanks scored 0.92 |
| Three more questions (is it the next turn, is it to a person, who is it to) | No better on the 160 subtle messages, for either model: 0.928 against 0.931 for Jev 1.16, 0.953 against 0.953 for Gemini |
| More facts in the state (who he last answered, how many spoke since, whether he asked something), and both ends of a long message | Within 0.01 either way on the same 160 |
| A small model trained on the scores and those facts | 0.997 against 0.996 for the plain average, held out by chat and week. Not worth a model to keep up to date |
| Waking when either model says so, or only when both do | Both worse than the average (0.993) |
| `min(addressed, wants_reply)` | It dropped working-thread instructions that score low on "said to him" |
| More history, or the group's culture notes | The area under the curve fell, as measured above |

## Recalibrating

1. Label messages in `data/evals/addressing/labels*.json`, which is gitignored:
   `{"labels": [{"row": <chat.db ROWID>, "label": "yes" | "yes-ish" | "optional" | "ambiguous" | "no"}]}`.
   "optional" is said to him but needs no reply. Live decisions in
   `data/state/addressing.jsonl` carry the row id, so the messages people
   corrected him on make good labels.
2. Run `bun scripts/addressing-calibrate.ts`. It rebuilds each row as of its
   own moment, asks the models exactly what production asks, prints the table
   for several thresholds, and writes
   `data/evals/addressing/calibration-<version>.json`. That file includes the
   `rates` the daemon uses. It also keeps every answer, so a second run pays
   only for new rows, about $0.0001 each.
3. Restart the daemon to load the new rates.

Any change to the questions, criteria or state shape must bump
`ADDRESS_QUESTIONS_VERSION`, because scores move with wording. Rewording the
setting text once shifted the mean `wants_reply` from 0.33 to 0.27 on the same
messages. A table measured on another wording or on other models is ignored.
Until there is one, the rate falls back to the score itself and the daemon logs
that it has done so.

## What is recorded

For each decision, `data/state/addressing.jsonl` holds:

- the row id and chat;
- the mode, the question version, the models and the threshold;
- each model's scores and their average, whether the message opens with another member's name, and the
  measured rate and its source;
- the streak, whether it went over budget, and whether he was actually woken.

It never holds the text: chat.db has that.

## What leaves the machine

In `shadow` or `on` mode, each candidate sends both models (through OpenRouter) the text of
the new message and the eight before it, the assistant's names, and the
senders as letters. No handles are sent, and no member names beyond what the
texts already contain. Only endpoints that keep nothing are allowed, as for
everything `src/jev/client.ts` sends: a model without one refuses the request. A check costs about $0.0001 and takes about a quarter of a second.

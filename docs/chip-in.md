# Chipping in

`[chip_in]`, off by default. When a group is going back and forth and nobody
has brought him into it, he may say something, the way anybody in the chat
might. It is a third thing beside two that already exist, and shares no
setting, limit or opt-out with either:

| | What sets it off | Setting |
|---|---|---|
| Missed-name check | A message that is for him and forgot his name | [`[group_addressing]`](group-addressing.md) |
| Proactive messages | A schedule, and something worth raising | [`[brown_nose]`](proactive.md) |
| Chipping in | Friends talking, and a good spot for a line | `[chip_in]` |

## How a moment is chosen

Code comes first, and most messages end there. Nothing is sent to a model
unless all of this holds (`src/gating/chip-in.ts`):

1. He answers in the group, `[chip_in].groups` covers it (every group, unless
   you list some), and it has not told him to stay out.
2. It is a live conversation: at least four messages from at least two people
   in ten minutes, and he has neither spoken nor been named in fifteen.
3. Everybody has stopped typing for `pause_seconds`. A newer message starts the
   wait again.
4. No turn is running in that chat, today's share is not used up, and his last
   remark was at least `min_minutes_between` ago. That wait doubles for each
   remark in a row that got no reaction, no swipe reply and no mention of him.

Then two decision models are asked three things at once: what is going on
(banter, plans, somebody asking, somebody sharing, or something private),
whether there is an opening a funny, easygoing friend would take, and whether
a remark would be unwelcome. The score is the average of the opening and of
being welcome, over both models. If either model calls it private, or either
gives no answer, he is not given the moment. If somebody spoke while the models
were thinking, it is gone.

The score is recorded and, by default, decides nothing (`threshold = 0`). Over 43
moments where somebody chose between his lines and no response, the ones they
wanted scored no higher than the ones they did not, and a bar of 0.7 would have
let through 2 of the 35 they wanted. What holds him back is the list above and
his own judgement. Set a threshold if `report` shows one that works in your
groups.

## What he is told

His turn opens with a `Chipping in:` note instead of the usual one about how he
was addressed (`describeChipIn`, `src/channels/envelope.ts`). It says that nobody
asked, what kind of moment it looked like, what tends to land and what to leave
alone. What lands is taken from the lines people in real groups picked. Out of
151 lines across 33 moments, one aimed at a particular person was picked 31% of
the time, any other 16%, and one about himself 10%. A note that put catching
somebody first sent him looking for it, and over ten more moments the older
note's lines were picked five times to one where both were on offer. The person
picking called both right, only different. So he is given the two as equals:
answer what was just said, or catch somebody on something when it comes by
itself, and leave himself out of it. A few words
to a line, or `KEEP_QUIET`. What he says, and whether, is his.

He is also shown the answers themselves (`src/gating/chip-in-examples.ts`):
eight moments with the line that was picked or written, and two where nothing
was wanted, different ones each time. A group is only shown its own, because
each comes with a few of that group's messages. One from the last day is left
out. They are written to `data/state/chip-in-examples.json` when `label` or
`choose` finishes, or by `examples`, and stay on this machine but for the turn
they are shown in. A group nobody has answered for has none, and goes by the
note alone.

Nobody is waiting for such a turn, so it owes nothing: no typing bubble, no
feature offered, no second try when it fails, and nothing kept to answer after
a restart. If somebody names him before it starts, it is an ordinary turn.

## Turning it off in a group

Anybody in the group can say so. He has `set_chip_in(enabled)` there, which
covers that group only and outranks the config. It does not stop him answering
when spoken to.

## Tuning it

Whether a moment was right is a matter of taste, so it is measured against the
taste of somebody in the chat:

```bash
bun scripts/chip-in-tune.ts collect      # real moments from the last 60 days, scored once
bun scripts/chip-in-tune.ts label        # yes, either way or stay out, in a browser
bun scripts/chip-in-tune.ts again        # some of them a second time
bun scripts/chip-in-tune.ts report       # what each threshold would have done
bun scripts/chip-in-tune.ts propose      # his own turn on 20 past moments, four times each
bun scripts/chip-in-tune.ts choose       # pick the line to send, or no response
bun scripts/chip-in-tune.ts picks        # what was picked, and when he was right to stay quiet
bun scripts/chip-in-tune.ts examples     # show him the answers; label and choose do it too
```

`collect` covers every registered group, listed or not, and sends those moments
to the two models. The page answers on this machine only and shows no scores.
Everything it writes is in `data/evals/chip-in/`, which is gitignored.

Anybody's standard moves while they label. `again` asks a mix of early and late
ones afresh without showing the first answer. The newer one counts, and `report`
says how often the two agree: no threshold can do better than that.

Start with `propose` and `choose`. Asked about the moment alone, the first person
to use this gave answers that no question to a model could predict (over 109
moments, the better one of two came out ahead 59% of the time, where guessing
gets 50%), and three quarters of the yeses came with a line they had in mind.
The line is what people judge.

`propose` runs the turn he would have had: his prompt for that group, the message
with its thread, what recall would have found by that day, his model and effort.
Nothing can be sent, because web search and page reading are the only tools he
gets. He starts without the group's running conversation, which already holds
what was said next, and his notes are today's. It is his model at full effort, so
it costs far more than the scoring: about $0.04 a turn, 80 turns in a run.
Every run uses moments nobody has answered, and `choose` shows only those.
Earlier answers stay in `choices.json`, and the lines they were given for in
`lines.json`.

`mode = "shadow"` records what he would have done in `data/state/chip-in.jsonl`
(row ids, scores and the outcome, no text) and says nothing.

## What leaves the machine

For a group it covers, the message and the eight before it, senders as letters, to
the decision models through OpenRouter, only on endpoints that keep nothing and
train on nothing. That includes conversations he has no part in, so tell the
people in your groups before turning it on, or list only the groups where that
is fine.

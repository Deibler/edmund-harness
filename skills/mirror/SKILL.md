---
name: mirror
description: Put things on the household's smart mirror so they read well from across the room. Which component for which job, how to draw a widget with `blocks` (charts, rings, a month, a map, hours, pictures), the two states (passive and asked), how much to say, when to put nothing up, and how to check what really appeared. Read before putting anything on the mirror.
when: showing, updating or removing anything on the smart mirror
---

# Putting things on the mirror

A dark glass read from about 10 feet, often in passing. You cannot see it
unless you look. A widget should be understood from its picture first and its
words second.

## Two states

Everything on the glass is one or the other.

| | Passive | Asked |
|---|---|---|
| When | nobody has used the mirror | somebody wants something |
| How | `intent: "ambient"` | `intent: "answer"`, or `"focus"` for something in use |
| Looks | takes quiet turns around the reflection | takes the glass |
| Leaves | when you remove it | by itself |

Leave `intent` out and it is right: `answer` when you are replying to someone,
`ambient` on your own schedule, unchanged for an item already up. Give an
answer its own id; writing over a passive one leaves it passive.

The screen counts an answer's stay from the end of talking, and again after a
follow-up: a quick fact 30 s, a list or calendar 90 s, a timer, recipe or page
until it is over. Do not send a short `ttl_seconds`.

`mirror_asked`, no id needed: `keep_up` ("keep that up"), `go_back` ("go
back": also how a recipe is taken down), `thats_all` ("that's all": answers go,
a running timer or recipe stays). A plain "keep that up",
"go back" or "that's all" spoken at the mirror is handled before you hear it.

Passive is only what is worth a glance. Nothing worth it: the clock alone.
A real warning (weather, a timer ending) may break in: `priority: 80` or more.

## Before you send

1. **Should it go up at all?** No, when: speech already answered it; it is
   private (health, money, messages, a gift) and others may walk past; you are
   unsure it is true; it is a log of what you did.
2. **One thing.** One subject per item, one item per answer. Not rain and
   dinner together.
3. **What would I draw?** Never a sentence where a shape says it: a comparison
   is two columns, time left a ring, a place a map, change a line, the next
   hours a strip.
4. **No icons as decoration**, and no icon standing in for a word.
5. **About 12 words.** Leave out the question repeated, greetings, sources,
   "as of", units said twice, anything the clock shows. Over 30 is refused.
6. **Real numbers only.** Never invent a value to fill a chart, and never use a
   picture of some other food, place or thing as theirs.

Text is read from 10 feet: what carries the point is never drawn under 74 px,
and only extras (hour marks, weekdays, day numbers) go down to 44. Nothing
shrinks to fit, so what does not fit is paged or reported missing. Send less.

## Which component

| Job | Use |
|---|---|
| Almost anything with a number, a time, a place or a few facts | `blocks` |
| Today's weather in a corner, left up | `weather` |
| A countdown that ticks by itself | `timer` |
| News headlines | `story_list` |
| A priced list | `menu` |
| A recipe being cooked, whole | `recipe` (one step on its own: `blocks`, `intent: "focus"`) |
| A message waiting for "send" | `message_draft` |
| A route | `route_map` |
| A photo or a chart file | `image_card` (copy `treatment` from `push_mirror_asset`) |
| Words that cannot be drawn | `text_block`, one or two short sentences |

`table` and `list_card` are for when the names themselves are the answer
("what did we make in December"). Send every row and put the count in the
title ("8 in December"); the screen shows a page at a time.

## blocks

A whole request, the same for `preview_mirror_content`, `render_mirror_content`
and `update_mirror_content` (which needs the `id`):

```json
{"component":"blocks","id":"answer:rain","intent":"answer",
 "props":{"title":"December rain","children":[
  {"type":"columns","unit":"\"","bars":[
    {"label":"2026","value":5.75,"tone":"accent"},
    {"label":"usual","value":2.97,"tone":"muted"}]}]}}
```

`id` is yours to choose (letters, digits, `:_-`); sending it again replaces
that item. Every piece is an object with a `type`. Pieces stack top to bottom;
`row` puts up to 4 side by side; `column` stacks inside a row. Two levels of
nesting, 40 pieces, 8 pictures.

Words are any run with two or more letters, counted over the title and every
piece (not `alt` or `src`). Numbers do not count.

| Piece | Fields |
|---|---|
| `figure` | `value` (≤10 chars), `unit?`, `label?`, `size?` hero/display/title |
| `columns` | `bars:[{label, value, display?, tone?}]` 2 to 12, `unit?` |
| `columns` shows | each value above its bar (`display` replaces the number, `unit` is added); zero is a hairline. Best for up to 12 labelled values, e.g. rain by day |
| `series` | `values:[numbers]` 2 to 48, `labels?` 2 to 6 spread first to last (not one per value), `style?` line/area, `unit?`. The high and low are written at the left |
| `ring` | `value` = the part filled, out of `max`; `figure?` = what is read inside (≤6, say the days LEFT while the ring fills with days gone); `label?`, `size?` small/large |
| `month` | `month:"YYYY-MM"`, `marks:[{day, src?, alt?, tone?}]`, `today?` (day numbers). Draws the month's name and weekdays. A mark is a filled day; `src` puts their photo on it. `alt` is never shown |
| `map` | `marks:[{lat, lng, label?}]`, `span?` degrees across (8 to 360; 30 ≈ a country) |
| `hours` | `hours:[{time, icon, temp, chance?}]` 2 to 8 |
| `timeline` | `events:[{start:"HH:MM", end?, label}]` 1 to 6 |
| `steps` | `labels:[2 to 5]`, `current` (0 is the first) |
| `bar` | `value` 0 to 100, `label?`, `fact?` |
| `item` | `text`, `fact?` (right-hand side) |
| `image` | `src`, `alt`, `caption?`, `height?` small/medium/large, `treatment?` photo/chart |
| `icon` | `name`: sun cloud rain snow storm fog wind moon box truck home check; `size?`, `label?`. Only when the picture is the information |
| `text` | `text`, `size?` title/body/meta/label |
| `row`, `column` | `children` |
| `divider` | none |

`tone?` on most pieces: default, muted, accent (brass), warning (ember, for
the one thing to act on). There are no colours, pixel sizes or styles to set.

More examples:

```json
{"component":"blocks","id":"dinners","props":{"children":[
  {"type":"month","month":"2026-12","today":29,"marks":[
    {"day":2},{"day":15},{"day":18},{"day":22}]}]}}
```

```json
{"component":"blocks","id":"trip","props":{"children":[{"type":"row","children":[
  {"type":"ring","value":27,"max":55,"figure":"28","label":"days left"},
  {"type":"figure","value":"Jan 26","label":"We leave","size":"title"}]}]}}
```

A `blocks` countdown is a still picture: send it again each day it stays up.
For minutes and seconds that tick on their own use `timer`:
`{"component":"timer","props":{"label":"Rice","endsAtMs":1798600000000,"detail":"then rest 5"}}`.

## Moving things by hand

When someone says top, middle, bottom, bigger, smaller, leave it there, hide
it or put it back: `move_mirror_content` with the id (`place`, `size`,
`keep`, `hidden`, `automatic`). Their choice beats the automatic arrangement
until you hand it back. Tell them where the answer says it landed, and if it
did not move, say that.

## Look before you say it is up

- Anything new, large or `blocks`: `preview_mirror_content` first. You get the
  picture and the report; nobody sees it. Fix and try again.
- Every render, update and remove answers with what the screen drew:
  **shown** (whole), **shrunk** (all there, smaller), **waiting** (its turn has
  not come, or it is behind a newer answer), **GONE** (its time was up),
  **cut** (says how much is missing), **not drawn**. It also names what
  overlaps. Where the report and `list_mirror_content` disagree, the screen is
  right.
- Say "it's up" only for shown, or after `look_at_mirror` satisfied you. If it
  was cut or waiting, fix it, or say exactly what is missing.
- NOT CHECKED means you do not know. Say that.

In the picture, check: can the big thing be understood without reading? Is
anything cut, crowded or lopsided? Is every word needed?

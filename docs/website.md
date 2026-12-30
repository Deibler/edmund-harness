# The website

The same conversation as in Messages, on a computer or any browser. A person
asks Edmund for the link; he texts it to them; the page opens on everything
said so far, what he is working on, the files that changed hands, the topics
the conversation has had, the reminders he keeps and what he remembers.

It is one conversation in two places, not a second one. A message written
there enters the person's own iMessage session exactly as a text does. The
reply goes where the question came from: a turn made only of website messages
is answered on the site, and a text in the turn makes the answer a text. "Text
me that" from the site is a text.

## Turning it on

1. Give it an address of its own, `https` and with nothing else served there,
   and point a tunnel at `http://127.0.0.1:4750`.
2. In `config.toml`, set `[webchat] enabled = true` and `origin`, then
   `bun run portal:build`.
3. Restart both processes: `edmund restart` for the daemon and the dashboard.

The site refuses to start on an address that also serves the pages Edmund
builds, because a script in one of those would share an origin with the
conversation. Keys and defaults are in
[configuration.md](configuration.md#webchat).

## Who gets in, and how

| | |
|---|---|
| Who | An iMessage DM of someone on the allowlist, in one of `tiers`. Never a guest or the SMS line. A group has a page to look at and no conversation ([below](#a-groups-page)) |
| The link | `send_chat_link` texts it to the person's own chat and never shows it to the model. The secret is after the `#`, which a browser does not send to a server. It works once, within a day |
| A link in any other text | Edmund writes the plain address, of the site or of a job. On its way to the person's own chat it is given the same secret, and the code goes under it (`src/webchat/signed-links.ts`). It is made for whoever the text goes to. A guest and the SMS line get the plain address, and a group a key to its own page |
| The code | Nine characters texted with the link, for a computer without Messages. The same invitation: using either uses both |
| A browser | A random secret in a `__Host-` cookie no script can read, tied to one conversation. It ends after 14 days unused, after 90 days whatever its use, or when anyone signs it out |

Each sign-in is texted to the person's phone. The site writes down that the
text is owed before it lets the browser in, and the daemon sends it: at once,
or when it or Messages is back, saying how long ago the sign-in was. The page
says whose conversation a link opens, and has nothing to press until it can. A
browser signed in to one conversation is not moved to another. Only keyed
hashes are stored.

**Taking someone off.** The config is read as it is now, so nothing here needs
a restart.

| | |
|---|---|
| Off the allowlist, or out of `tiers` | Signed out everywhere at their next request, and their links are void. |
| On `[allowlist] blocked` | Refused at their next request, and still signed in when the block is lifted. It works beside an open allowlist and covers everything else too ([operations](operations.md#blocking-somebody)) |
| `LOCKDOWN` | Everybody is signed out, the operator too, every link is void, and nobody gets in until it is off. Then each browser needs a new link |
| The site turned off, or a config that cannot be read | Nobody gets in, and nobody loses their sign-in |

**Guessing.** Only failures count: 12 in ten minutes from one address (an
IPv6 /64), 60 from one /48, 20,000 codes from everywhere together. A link's
secret is too long to guess and is looked up whatever the count says, so
nobody can use up a real person's way in.

**The link stays out of what is read.** The invitation is a text in the
conversation, and until it is used or a day old it opens it. Everything that reads the
conversation for the model, for search, for recall or for the topics passes it
through `withoutSignIn` (`src/util/sign-in-text.ts`) first, before any match, so
a search cannot find it a letter at a time either. `tests/sign-in-hidden.test.ts`
fails for a new reader that does not. A model with a shell can still read
`chat.db` itself.

## A group's page

With `[webchat] groups = true`, a job started in a group chat comes with a link
too, and anyone in the group can open it. What opens is a page with that
group's tasks and nothing else: what Edmund is doing for the group, who is on
each job, who waits for whom, what kind of step each is at, and what is done.
Nothing on it can be pressed to change anything. "Send us the link" in the group
gets the page with all of them, `/group`.

- **A key, not a sign-in.** Everybody in a group has the same text, so its link
  works for all of them, any number of times, for seven days from that text. It
  is after the `#`, and the page sends it as a header with each thing it asks.
  Nobody is signed in by it, and there is no code.
- **It opens four reads and no more** (`dashboard/server/chat/group-routes.ts`).
  Nothing a signed-in browser may ask takes it, and those four take nothing
  else: `tests/webchat-group.test.ts` tries it on every other route there is.
- **What the helpers wrote is not there**: their instructions, what they told
  each other, results and files. It is as for everyone but the operator, since a
  helper may have been told what Edmund knows from elsewhere. What came of a job
  is what he texts the group.
- **Whoever it is passed on to can look as well**, and somebody who has left the
  group can until it ends: Messages does not reliably record that a person left.
  "We don't want those links" (`job_links`) ends every one the group has, at
  once. So do `LOCKDOWN`, taking the group off `[allowlist] groups`, and erasing
  it. With `groups` turned off they are refused, and work again when it is on.
- **Its own rule** (`groupRefusal`, `src/webchat/admission.ts`). To the rule for
  people a group is always refused, so no mistake here opens a conversation.

The page is `dashboard/user-web/group.html` and `src/group/`. It is made of the
parts of the job page, which ask the session store whether they are on it.

## How it fits together

| Piece | Where |
|---|---|
| What was written there | `src/webchat/store.ts`, `data/db/webchat.db`. Every reader of a chat's history gets it merged in through `ChatDb.side` |
| Handing a message to the session, and the live turn | `src/webchat/channel.ts` in the daemon, reached over a loopback door with a key that changes at every start |
| The site's server | `dashboard/server/chat/`, in the dashboard's process on a port of its own |
| The page | `dashboard/user-web/src/chat/`, built with the portal; colours and type in `src/index.css`, shapes in `src/styles/` |

A process that opens `chat.db` to read what a person said calls
`attachWebTranscript`, or it sees only the half that went through Messages.

**Files.** Messages in iCloud takes attachments off the Mac after a day or
two and leaves their name and size. The site then finds the copy that was
taken when the file arrived, or the original Edmund sent, which
`send_attachment` notes in `sent_files`. What it cannot find says "Open it in
Messages".

**A file from someone else is not trusted.** What it may do in the browser is
in `serve-file.ts`. A page runs its scripts only when Edmund made it, only in a
frame of the site, and with no origin, no cookie and nothing to load. It is not
sealed: a browser lets any script open a direct connection (WebRTC), so a page
he fills with private things could still send them out. Opened any other way a
page is a download, and so is SVG. What was read is not kept by the browser,
and a browser signed out from somewhere else is told to forget the rest.

On the Mac, `sips` and `afconvert` open a file shut in: that one file, no
network, no other program (`src/media/picture-guard.ts`, which the photos he is
shown in a turn go through as well). No sandbox, no preview. A picture is
measured first, and is left alone over 64 megapixels or when it is not what its
name says. A spreadsheet is read in a process of its own for at most five
seconds. The system ends each of them after that much work even when the
process that started it is gone (`withCpuLimit`). Each conversation has one
such piece of work going at a time (`turns.ts`). He is given the path of his own copy of a file, never one with
the name it was sent under in it.

A conversation may keep 4 GB and 5,000 files, previews included, everybody
together 12 GB, and nothing is taken once 5 GB of the disk is left
(`file-room.ts`). Previews are in the conversation's own folder and go when it
is erased. An upload never sent is gone in a day.

**Security words.** `LOCKDOWN` is refused on the site with a note to text it,
and an alert is answered by text only: a browser left open must not be able to
answer one. A print can be approved there; letting someone approve their own
prints takes a text.

## Tasks

The conversation is where nearly all talking happens, and the menu says so: it
is the large row, and Tasks is a lighter one under it. A task is for one thing
kept apart. "New task" opens an empty window; the first message starts it, and
it is given a name after the first answer.

- **It is Edmund, in a session of its own**, keyed as the person's own key and
  `#task:<id>` (`src/sessions/key.ts`). Everything about the person (their
  file, folder, trust, topics) is read by `conversationKey`; what is said, the
  turn, its agents and what wakes it go by the whole key.
- **The conversation knows.** At its next turn the main session is told once
  what happened in each task, on either line, and the `tasks` tool reads one
  in full. A task is told nothing of the others.
- **Delivery is given the thread, not told "the website".** For its first
  twenty minutes live, a task's answers went to the conversation: the turn
  passed a yes, and the handle is the same for both. `website` in
  `DeliverArgs` is the key now, and `tests/webchat-turn.test.ts` runs a whole
  turn, from what was typed to what is stored.
- **What stays in the conversation:** approvals, the offer of a feature, and
  reminders set without a task.
- **Four at once for each person, eight on this Mac.** A task takes its place
  when the message is sent and gives it back when it is answered, so a burst
  cannot pass the limit; a message still waiting after a restart holds its
  place, and one from somebody no longer let in is dropped. Closing a task
  hides it and stops nothing.

## Topics

`[topics]` sorts each direct conversation into what it has been about, ten
minutes after a talk goes quiet or when the site is opened. It serves both
places: in Messages, a message that seems to be about an earlier topic brings
where it stands into the turn, and after a compaction he is given what is
still open. The `topics` tool reads one back in full.

The sorter is a model elsewhere, so each line is made fit to leave first
(`src/topics/outgoing.ts`): links lose their tokens and queries, codes and
passwords go, and a line holding a key of this machine is not sent at all.

An erase leaves the time it happened. Without it the next pass would read the
last three months of messages and make every topic again.

## A job

Work given to [helpers](helpers.md) has a page of its own, at `#job/<id>` and by
a link at `/job/<id>`.

- **The team first**: Edmund, who he sent off, and who waits for whom. Then the
  channel, as a talk between them. Pressing one shows what it was asked, each
  step it took and what it posted, at `#agent/<id>` on the same page.
- **Once it is over**, what came of it stands on top, with the files.
- **What is written there goes to Edmund**, who directs the helpers. Anyone may
  stop a helper or the whole job; Edmund is told.
- **Only the operator reads the channel**, for the reason under "Whose eyes"
  below. Everyone else sees the team, who started and finished, and each kind
  of step.
- **The page asks every two seconds** while the job goes on, and is answered in
  a word when nothing has changed.
- **The link opens the job** (`dashboard/server/chat/job-link.ts`). Where they
  are signed in it goes straight there and leaves its secret unused. Anywhere
  else one press signs them in: the page says whose conversation it is first, so
  a preview cannot use the link up and nobody is moved into someone else's. Once
  it has been used, or without its secret, it asks for a code and then opens the
  job. Its preview has the title and the picture made for it. For a job that is not there, or whose person may not
  use the site, it is the site's own page, word for word.

## What Edmund is doing

- **An agent** by itself is watched on a page set like the conversation and with
  no field: only Edmund talks to it. Its record is written by the runner
  (`src/agents/record.ts`) and read as it grows. Those at work stand at the
  right of every page, with their last three steps.
- **Agents have no colour of their own.** A turning ring is work going on,
  everywhere on the site, and the word "Agent" says who it is.
- **Whose eyes.** An agent's instructions, its report and what it did each step
  to are shown to the operator only: they can hold what Edmund knows from
  elsewhere. Everyone else sees what it is for, each kind of step, and how it
  ended.
- **What a task was for** is read from its own instructions
  (`dashboard/server/chat/task-topic.ts`), among the topics being talked about
  when it began. By the time alone, work was filed under whatever else was
  going on.
- **A background step under a minute is not a task.** It is part of an answer.
- **A turn that nobody's message started shows its steps only.** Its words come
  when they are delivered: until then he may still decide to say nothing.
- **A turn's steps are kept** (`past_turns`), so a page that is loaded again
  shows them where they were while he worked.

## In plain words

His notes, his tasks and his reminders are written in shorthand for himself.
`src/webchat/plain/` has a small model give each a title and one sentence,
once, for whoever has the site open; a changed note is worded again and a
forgotten one is deleted with its wording. His exact words are a press away.
`[webchat].words_model = ""` turns it off, and the page shows his own.

A job he set for himself is listed without its words, which are written for
the model: `src/cron/visible.ts` says which jobs a page may tell of, and only
those are given to the small model.

No list runs on down the page (`chat/parts/Pager.tsx`): what does not fit the
window is a leaf further. Something long is shown as an excerpt
(`chat/parts/Excerpt.tsx`) with all of it on a page of its own. The only things
that open over a page are the search and, on a phone, the menu.

## Hiding it

Hide puts a plain page for notes over the site at once, through an open search
or file. Any transition inside keeps what it is on drawn underneath until it
ends, so `index.css` stops them all while the page is hidden. Hide also answers
a press through the shade of an open search or menu, but not one that lands on
a control of theirs: on a phone the search's close button lies over it, and
closing the search hid the site.

## Staying quick

The site shares one thread with the rest of the dashboard, so anything slow in
a request is felt by every open page.

- **Every open page asks what stands beside the conversation every second and a
  half.** What is worked out for it is kept until something it was worked out
  from changes (`task-topic.ts`): done afresh each time, it held the thread for
  a second at a time.
- **No request reads a conversation's messages to find which are wanted.** A
  message is a page of the disk. `chatsOfPerson` and the list of files go by
  Messages' indexes.
- **The page's lists are read once as it opens**, and again after a turn or
  when a lost line comes back (`chat/state/connection.ts`).

Measured on the longest conversation, 2026-12-23: a reload showed its words
after 1.0 to 3.6 s before this, and 0.3 to 0.4 s after.

## Working on it

`bun scripts/webchat-demo.ts` runs the site with invented people and prints a
link. Nothing real is read or sent. The words that make the stand-in fail, go
away or write at length are at the top of that file. Build it somewhere other
than `dashboard/user-web/dist`: that folder is what the live site serves.

## When he brings it up

People do not know the site exists, and they photograph their computer screens
to show Edmund what is on them. `src/webchat/offer.ts` puts a note in a direct
message's turn when it would help: they sent a picture, they wrote about a
computer, a file or their work email, or it is a weekday between 8 and 5 (once
a day). The note says what the site is and how to say so. Whether to is his
decision, and it tells him to leave it out when somebody is ill or upset.

- Never for somebody who has signed in, in a group, on the SMS line, or on a
  turn that came from the site.
- What he has said is read from his own sent texts ("my website"), not kept
  separately: quiet for a week after one, and three days in all.
- For two days after he brings it up, and whenever they ask, the turn has the
  facts instead: what it is, what it costs, what an employer can see.
- `[webchat] website note shown to the turn` in the log says when and why.

The announcements (`src/announce/`) offer on a timer. Of 44 such offers two
were ever mentioned, which is why this one is tied to the moment.

## On a phone

- **Nothing of the page is fixed to the window.** Safari on an iPhone fills the
  space under its toolbar with the colour of whatever is fixed at the edge. The
  page is laid out absolutely, and the cloth fades into the page's plain colour
  before it gets there. `tests/webchat-phone.test.ts` holds it.
- **The keyboard** covers the page and slides it up. `lib/keyboard.ts` measures
  both (`--covered`, `--slid`) and the shell and the sheets follow. The
  page must not zoom into the field as well: Safari does when a field's text is
  under 16 px on the screen, and at a page size of 85% ours is 13.6
  (2026-12-23), so `lib/page-size.ts` holds the size on an iPhone. The
  sign-in page stands in the middle, and moves above where a keyboard reaches
  once its field is in use: an app's own browser may lay buttons over the page
  as well.
- **`chat/parts/Panel.tsx`** is a window where there is room and a sheet from
  below on a phone, with its buttons at the bottom.
- **`styles/touch.css`** has the sizes: 2.75rem at least for anything pressed.
  Hover styles are written inside `@media (hover: hover)`, or they stick.
- **A limit on lines goes on what is inside a button**, never on the button:
  Safari does not follow it there. Rows and cards have a height, so whatever
  is written in one has a limit.

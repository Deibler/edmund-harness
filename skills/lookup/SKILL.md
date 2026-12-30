---
name: lookup
description: How to find things out online. One tool searches and one reads; this says what each does on its own, how to read what comes back, and the backups in order when a search comes back thin or a page will not open.
when: looking something up online, and when a search misses or a page will not open
---

# Looking things up

Two tools do nearly all of it. `web_search(query, count?, kind?, since?, engine?)` finds pages.
`web_fetch(url, mode?, max_chars?)` reads one. Everything below is what to
do around them, and what to do when one of them comes back short.

## Before the web

A source built for the question beats a search. Weather goes to the weather
tools, never a search. What someone said before is in `search_history(query, limit?)`,
not online. A person's own account (their workouts, their calendar) is in the
tools connected for them. A question with several angles that they will read
later is a job for helpers (`read_skill("agents")`).

## The ordinary path

1. **Search with the words the page would use.** The official name, the
   model number, the town. Add a year or "today" only when it has to be
   recent. Quote an exact phrase. `site:` pins it to one source.
   `since` ("day", "week", "month", "year") keeps old pages out. `kind`
   picks what to search: "news", "images", "videos", or "pages".
2. **Open the best one to three results** with `web_fetch`, in the same
   step, side by side. Or search with `kind: "pages"`, which brings the text
   of the best pages back at once. It comes from the search engine's index,
   so no site can turn it away, and it can be partial or a while old. Each
   one is paid for, so use it where it saves opening several pages, or where
   the answer is on shops and news sites that refuse readers.
3. **Take the fact from the page.** A search description is a pointer, and
   it can be months old. Prices, stock, hours, schedules, scores and
   standings come from a page you read this turn.
4. **Say where it came from** when it matters: one link, not a list.

## Which engine

`engine` picks who does the searching. Leave it out for an ordinary question.
Pick one when you know what the search needs:

- **`brave`**: the fastest, under a second, with dates and text from the page.
  The only one that searches news, images and videos. Each search is paid for,
  so not for a long hunt.
- **`openai`**: about 4 seconds. Current news, local pages, and one site at a
  time with `site:`.
- **`claude`**: about 6 seconds. Up to 20 links and a written summary of them.
  For a question that many pages answer in part, or an obscure document. Its
  summary can be wrong: open the page.
- **`duckduckgo`**: about 3 seconds, in this Mac's own browser. The usual ten
  results with a line from each. Keeps to `since` and `site:`. Asked many times
  quickly it wants proof of a person, and another engine answers instead.

They miss different things. When it matters, ask two in the same step and
compare. The first line of a result says which one answered. Only the engines
set up here are offered.

## What `web_fetch` already does for you

It asks the site. A page that will not come that way is opened in a browser
on this Mac, with no logins. Failing both, it gives a stored copy. It
remembers what each site needs, so it starts with the way that works.

So never send the same address to another tool. It also reads PDFs and JSON.
Four things in its result are worth reading every time:

- **`[A stored copy from <date> …]`** at the top: the site would not answer
  today and this is an older copy. Fine for an article or a recipe. Give the
  date with any price, stock, hours or schedule you take from it.
- **`[The site would not answer, so this is the text a search engine's index
  holds …]`**: part of the page, with no date. Something it does not mention
  may still be on the page.
- **`[Only N characters of text came back …]`** at the bottom: probably an
  empty shell or a wall. State nothing it does not show.
- **`COULD NOT READ <address> (…)`**: every way was tried, and the brackets
  say what each one met. You have not seen the page.

`references/how-reading-works.md` has the detail, for when a result looks odd.

## When the search misses

Try these in order, and stop at the first that works.

1. **Another engine.** The same words, with a different `engine`. If the first
   line says the one you picked gave no answer, that has been done for you.
2. **Reword.** Fewer words. The official name, or the other spelling. Drop
   the question words. Search the thing, not the question.
3. **Pin the source.** `site:` with the maker's, the agency's or the league's
   own domain.
4. **News by date.** `kind: "news"` with `since` lists recent articles with
   their dates, at addresses that open. (Links out of Google News do not.)
5. **Several angles at once:** a job with a helper for each (`start_job`).

## When a page will not open

`COULD NOT READ` means the reading is finished, not that the answer is out
of reach. In order:

1. **The same fact somewhere else.** Search the page's title in quotes. Take
   the maker's own page in place of the shop's, or the shop's in place of
   the maker's. A wire story runs on many sites. A news item about a rule
   or a report links the original.
2. **A source built for programs.** Scores, standings, packages, books,
   papers, tides, earthquakes, exchange rates and more answer `web_fetch`
   directly as JSON, with no wall to meet: `references/sources.md`.
3. **An older copy on purpose.**
   `https://web.archive.org/web/<YYYYMMDD>/<address>` opens the copy nearest
   that day. Say its date.
4. **It needs a login or a click** (their order, a booking, a search form):
   the Chrome tools, which the system prompt says how to load.
5. **A picture of it for the person:** `cf_screenshot(url, async:true)`,
   then send the file.
6. **Still nothing.** Say so in one line, with what you did find, and ask for
   a screenshot or the detail. Never fill a page in from a search
   description or from memory.

## Many pages

A handful in one step, side by side, is fine. For a long chain of slow ones
pass `async: true`. Past ten sources, give it to a helper with `start_job`
and keep the conversation moving.

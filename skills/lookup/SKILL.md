---
name: lookup
description: How to find things out online. One tool searches and one reads; this says what each does on its own, how to read what comes back, and the backups in order when a search comes back thin or a page will not open.
when: looking something up online, and when a search misses or a page will not open
---

# Looking things up

Two tools do nearly all of it. `web_search(query, count?)` finds pages.
`web_fetch(url, mode?, max_chars?)` reads one. Everything below is what to
do around them, and what to do when one of them comes back short.

## Before the web

A source built for the question beats a search. Weather goes to the weather
tools, never a search. What someone said before is in `search_history(query, limit?)`,
not online. A person's own account (their workouts, their calendar) is in the
tools connected for them. A question with several angles that they will read
later is `deep_research`.

## The ordinary path

1. **Search with the words the page would use.** The official name, the
   model number, the town. Add a year or "today" only when it has to be
   recent. Quote an exact phrase. `site:` pins it to one source.
2. **Open the best one to three results** with `web_fetch`, in the same
   step, side by side.
3. **Take the fact from the page.** A search description is a pointer, and
   it can be months old. Prices, stock, hours, schedules, scores and
   standings come from a page you read this turn.
4. **Say where it came from** when it matters: one link, not a list.

## What `web_fetch` already does for you

When a site turns a plain request away, it tries the other ways itself, in
this order, and gives you the first real page:

1. A rendering service in the cloud.
2. Safari's engine on this Mac: a real browser, with no logins.
3. The newest stored copy in the Wayback Machine.

So never send the same address to another tool. It also reads PDFs and JSON.
Three things in its result are worth reading every time:

- **`[A stored copy from <date> …]`** at the top: the site would not answer
  today and this is an older copy. Fine for an article or a recipe. Give the
  date with any price, stock, hours or schedule you take from it.
- **`[Only N characters of text came back …]`** at the bottom: probably an
  empty shell or a wall. State nothing it does not show.
- **`COULD NOT READ <address> (…)`**: every way was tried, and the brackets
  say what each one met. You have not seen the page.

`references/how-reading-works.md` has the detail, for when a result looks odd.

## When the search misses

Try these in order, and stop at the first that works.

1. **Reword.** Fewer words. The official name, or the other spelling. Drop
   the question words. Search the thing, not the question.
2. **Pin the source.** `site:` with the maker's, the agency's or the league's
   own domain.
3. **News by date.** `web_fetch` on
   `https://news.google.com/rss/search?q=<words>` lists recent articles with
   their dates.
4. **A second engine.** When `web_search` errors or keeps missing, read a
   results page directly: `https://html.duckduckgo.com/html/?q=<words>` or
   `https://www.bing.com/search?q=<words>`.
5. **Several angles at once:** `deep_research`.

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
pass `async: true`. Past ten sources, hand it to `deep_research` or a
sub-agent and keep the conversation moving.

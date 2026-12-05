# How `web_fetch` reads a page

For when a result looks odd, or you need to know what was and was not tried.

## The order

1. **The site itself**, with a plain request. Most pages answer here in
   about half a second.
2. If the site refuses (a status that turns clients away, a wall page, a
   timeout, or under 300 characters of text), the readers are asked in turn:
   - **The rendering service** (`cloudflare` in the log), when the
     deployment has one. About 2 seconds. It tells the site what it is.
   - **Safari's engine on this Mac** (`safari`). A real browser engine with
     nothing on screen. It asks plainly first, and under Safari's name if
     that meets a wall. Usually 3 to 8 seconds, at most about 25. It has no
     logins and keeps nothing between pages.
   - **The Wayback Machine** (`archive`): the newest stored copy, with its
     date. A copy over 30 days old is used only when nothing live answered.
3. A page that is gone (404, 410) is reported gone. No reader is asked,
   because none has it either. The archive may: ask it yourself with
   `https://web.archive.org/web/<YYYYMMDD>/<address>`.

## What it never does

- Solve a CAPTCHA or a "press and hold". A page that still shows one after
  every reader is reported as not read.
- Use anyone's login. A page behind a sign-in comes back as its sign-in
  page, or not at all. That is a job for the Chrome tools.
- Reach this machine or the home network. Those addresses are refused, in
  a redirect too.
- Hand the archive an address that carries a key or a token.

## Reading the `COULD NOT READ` line

The brackets list each attempt in order, for example:

    (the site: HTTP 403; cloudflare: only 0 characters; safari: refused too ("Just a moment..."); archive: nothing)

- `HTTP 403`, `429`, `503`: the site turned the request away.
- `refused too ("…")`: that reader was shown a wall with that title.
- `only N characters`: it got a page with almost nothing on it.
- `nothing`: it had no page (for the archive: no stored copy).
- `no answer in N s`: it ran out of time.

All four failing usually means the site is strict about who it answers,
not that the address is wrong. An address that is wrong says `HTTP 404`.

## Sites that are often strict

Big shops, job boards, some local news sites and some forums change what
they allow from day to day. The same address can open in the morning and
not at night. If one will not open, the product, the listing or the story
is nearly always on another site as well: go there before trying again.

## PDFs and data

A PDF comes back as its text, tables flattened. JSON and feeds come back
as they are. For a long one raise `max_chars` (default 40,000, up to
100,000), or read it in the sandbox with the shell.
